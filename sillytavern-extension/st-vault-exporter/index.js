/* ==========================================================================
   SillyTavern Third-Party Extension: ST Vault Exporter v2.2.0 (酒馆归档箱联动)
   放入路径: SillyTavern/public/scripts/extensions/third-party/st-vault-exporter/
   升级特性:
   1. 角色局部正则导出携带分组元信息（默认以当前角色名分组，保留原分组字段），
      并支持自动检测与勾选同步当前激活预设（Preset / Prompt Manager）中的正则。
   2. 自绘主题一致的「目标保存分组」下拉选择器（移除原生 datalist），
      按角色名独立存储与展示历史分组，支持一键删除单条历史分组与稳固相对定位。
   3. 磨砂半透明贴边吸附小尺寸悬浮书签按钮（静置降低透明度，不遮挡阅读），
      并支持日间纸质风 / 夜间低眩光风 / 跟随酒馆主题三态切换与高对比度输入框。
   4. 完整读取 SillyTavern 全量 ctx.chat 数组，支持分页加载更早楼层与楼层号直达跳转。
   5. 记录名称输入框默认留空（默认名称仅作 placeholder 提示），留空保存时自动回退。
   ========================================================================== */

(() => {
  const EXT_KEY = 'st_vault_exporter';
  const FLOOR_PAGE_SIZE = 80;
  const BALL_SIZE = 36;
  const EDGE_MARGIN = 4;

  const DEFAULT_SETTINGS = {
    endpoint: 'http://127.0.0.1:9527',
    defaultGroup: '',
    recentGroups: [],
    recentGroupsByChar: {}, // { [charName]: string[] }
    showFloatingBall: true,
    floatPos: null, // { edge: 'left'|'right', top: number } (also compatible with legacy { left, top })
    panelTheme: 'auto', // 'light' | 'dark' | 'auto'
    includeRegexSnapshot: true,
    includeGlobalRegex: true,
    includePresetRegex: false,
    includeAvatarThumb: true,
    deleteAfterPush: false,
  };

  function getCtx() {
    if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
      return SillyTavern.getContext();
    }
    return null;
  }

  function getSettings() {
    const ctx = getCtx();
    if (!ctx) return { ...DEFAULT_SETTINGS };
    if (!ctx.extensionSettings[EXT_KEY]) {
      ctx.extensionSettings[EXT_KEY] = { ...DEFAULT_SETTINGS };
    }
    return Object.assign({}, DEFAULT_SETTINGS, ctx.extensionSettings[EXT_KEY]);
  }

  function saveSettings(patch) {
    const ctx = getCtx();
    if (!ctx) return;
    ctx.extensionSettings[EXT_KEY] = Object.assign(getSettings(), patch);
    if (typeof ctx.saveSettingsDebounced === 'function') {
      ctx.saveSettingsDebounced();
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* -------------------- 3-State Theme Engine -------------------- */
  function detectSillyTavernTone() {
    try {
      const textCol = getComputedStyle(document.body).color || '';
      const m = textCol.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
        // Dark body text => light SillyTavern theme; light body text => dark theme
        return lum < 0.5 ? 'light' : 'dark';
      }
    } catch (_) {}
    return 'dark';
  }

  function applyThemeToElement(el) {
    if (!el) return;
    const cfg = getSettings();
    const mode = ['light', 'dark', 'auto'].includes(cfg.panelTheme) ? cfg.panelTheme : 'auto';
    el.setAttribute('data-stv-theme', mode);
    if (mode === 'auto') {
      el.setAttribute('data-stv-auto-tone', detectSillyTavernTone());
    } else {
      el.removeAttribute('data-stv-auto-tone');
    }
  }

  function syncAllThemes() {
    applyThemeToElement(document.getElementById('stv-float-ball'));
    applyThemeToElement(document.getElementById('stv-modal-backdrop'));
    applyThemeToElement(document.getElementById('stv-toast-box'));

    const cfg = getSettings();
    const mode = ['light', 'dark', 'auto'].includes(cfg.panelTheme) ? cfg.panelTheme : 'auto';
    const sel = document.getElementById('stv_panel_theme');
    if (sel && sel.value !== mode) sel.value = mode;
    document.querySelectorAll('#stv-modal-backdrop .stv-theme-opt').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.themeMode === mode);
    });
  }

  function setPanelTheme(mode) {
    const valid = ['light', 'dark', 'auto'].includes(mode) ? mode : 'auto';
    saveSettings({ panelTheme: valid });
    syncAllThemes();
  }

  /**
   * Explicit feedback notification: triggers both SillyTavern toastr AND a self-hosted
   * top Toast banner so success/failure messages are always clearly visible on mobile & desktop.
   */
  function notify(type, msg) {
    if (typeof toastr !== 'undefined' && toastr[type]) {
      toastr[type](msg, '酒馆归档箱');
    }

    let box = document.getElementById('stv-toast-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'stv-toast-box';
      document.body.appendChild(box);
    }
    applyThemeToElement(box);

    const prefix = type === 'success' ? '✅ ' : type === 'error' ? '❌ ' : type === 'warning' ? '⚠️ ' : 'ℹ️ ';
    const item = document.createElement('div');
    item.className = `stv-toast-item ${type || 'info'}`;
    item.textContent = prefix + msg;
    box.appendChild(item);

    setTimeout(() => {
      item.style.opacity = '0';
      item.style.transition = 'opacity 0.25s ease';
      setTimeout(() => item.remove(), 260);
    }, 3600);
  }

  /**
   * Capture compact 96x96 DataURL thumbnail of the active character avatar.
   */
  async function captureCharacterAvatarThumb() {
    try {
      const imgEl = document.querySelector('#avatar_load_preview, .mes:not([is_user="true"]) .avatar img');
      if (!imgEl || !imgEl.src) return '';
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise((res, rej) => {
        img.onload = res;
        img.onerror = rej;
        img.src = imgEl.src;
      });
      const size = 96;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const c2d = canvas.getContext('2d');
      c2d.drawImage(img, 0, 0, size, size);
      return canvas.toDataURL('image/jpeg', 0.78);
    } catch (_) {
      return '';
    }
  }

  function extractExplicitRegexGroup(r) {
    if (!r || typeof r !== 'object') return '';
    const candidates = [r.group, r.folder, r.category, r.groupName, r.tag];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) return c.trim();
    }
    return '';
  }

  function normalizeRegexScript(r, { fallbackName, defaultGroup, source, presetName } = {}) {
    if (!r || typeof r !== 'object') return null;
    const findRegex = r.findRegex ?? r.find_regex ?? '';
    if (!findRegex) return null;
    const disabled = Boolean(r.disabled ?? (r.enabled === false));
    if (disabled) return null;

    const explicitGroup = extractExplicitRegexGroup(r);
    const resolvedGroup = String(explicitGroup || defaultGroup || '').trim();

    const item = {
      id: r.id,
      scriptName: r.scriptName || r.script_name || fallbackName || '正则脚本',
      findRegex,
      replaceString: r.replaceString ?? r.replace_string ?? '',
      trimStrings: Array.isArray(r.trimStrings)
        ? r.trimStrings
        : (Array.isArray(r.trim_strings) ? r.trim_strings : []),
      placement: Array.isArray(r.placement) ? r.placement : [2],
      disabled: false,
      markdownOnly: Boolean(r.markdownOnly ?? r.markdown_only),
      promptOnly: Boolean(r.promptOnly ?? r.prompt_only),
      substituteRegex: r.substituteRegex ?? r.substitute_regex ?? 0,
      minDepth: r.minDepth ?? r.min_depth ?? null,
      maxDepth: r.maxDepth ?? r.max_depth ?? null,
      source: source || 'character',
    };

    for (const key of ['group', 'groupName', 'folder', 'category', 'tag']) {
      if (typeof r[key] === 'string' && r[key].trim()) {
        item[key] = r[key].trim();
      }
    }

    if (resolvedGroup && (source !== 'preset' || explicitGroup)) {
      item.group = resolvedGroup;
      item.groupName = resolvedGroup;
    }
    if (source === 'preset' && presetName) {
      item.presetName = presetName;
    }
    if (source === 'character' || source === 'preset') {
      item._hasExplicitGroup = Boolean(explicitGroup);
    }
    return item;
  }

  /**
   * STRICT Character-Scoped Regex Collector:
   * ONLY reads `charObj.data.extensions.regex_scripts` on the active character card.
   * Preserves any existing group metadata on the script, or defaults to the active character name.
   */
  function collectCharacterScopedRegexOnly(ctx, charName) {
    try {
      const charObj = ctx?.characters?.[ctx.characterId];
      const scoped = charObj?.data?.extensions?.regex_scripts;
      if (!Array.isArray(scoped)) return [];
      const fallbackGroup = String(charName || ctx?.name2 || 'Character').trim() || 'Character';
      const result = [];
      for (const r of scoped) {
        const normalized = normalizeRegexScript(r, {
          fallbackName: '角色局部正则',
          defaultGroup: fallbackGroup,
          source: 'character',
        });
        if (normalized) result.push(normalized);
      }
      return result;
    } catch (e) {
      console.warn('[ST Vault] Failed to read character-scoped regex:', e);
      return [];
    }
  }

  /**
   * Resolve the currently active SillyTavern preset name (Chat Completion / Prompt Manager / Text Completion).
   */
  function resolveActivePresetName(ctx) {
    try {
      const pm = typeof ctx?.getPresetManager === 'function' ? ctx.getPresetManager() : null;
      const fromPm = pm && typeof pm.getSelectedPresetName === 'function' ? pm.getSelectedPresetName() : '';
      if (typeof fromPm === 'string' && fromPm.trim()) return fromPm.trim();

      const pmOpenAi = typeof ctx?.getPresetManager === 'function' ? ctx.getPresetManager('openai') : null;
      const fromOpenAiPm = pmOpenAi && typeof pmOpenAi.getSelectedPresetName === 'function' ? pmOpenAi.getSelectedPresetName() : '';
      if (typeof fromOpenAiPm === 'string' && fromOpenAiPm.trim()) return fromOpenAiPm.trim();

      const fromSettings = ctx?.chatCompletionSettings?.preset_settings_openai;
      if (typeof fromSettings === 'string' && fromSettings.trim()) return fromSettings.trim();

      const domSelectors = [
        '#settings_preset_openai option:checked',
        '#settings_preset_textgenerationwebui option:checked',
        '#settings_preset_kobold option:checked',
        '#settings_preset_novel option:checked',
      ];
      for (const sel of domSelectors) {
        const text = document.querySelector(sel)?.textContent?.trim();
        if (text) return text;
      }
    } catch (_) {}
    return '';
  }

  /**
   * Collect raw regex script objects from SillyTavern's active Preset / Prompt Manager locations.
   */
  function collectRawActivePresetRegexScripts(ctx, detectedName) {
    const rawCandidates = [];

    const pushIfArray = (arr) => {
      if (Array.isArray(arr) && arr.length > 0) {
        rawCandidates.push(...arr);
      }
    };

    try {
      // 1. Official PresetManager active preset object (Preset / Prompt Manager scoped regex)
      if (typeof ctx?.getPresetManager === 'function') {
        const managers = [ctx.getPresetManager(), ctx.getPresetManager('openai')].filter(Boolean);
        for (const pm of managers) {
          const name = (typeof pm.getSelectedPresetName === 'function' ? pm.getSelectedPresetName() : '') || detectedName;
          if (name && typeof pm.getPresetSettings === 'function') {
            const presetObj = pm.getPresetSettings(name);
            pushIfArray(presetObj?.extensions?.regex_scripts);
            pushIfArray(presetObj?.regex_scripts);
          }
          if (name && typeof pm.getCompletionPresetByName === 'function') {
            const presetObj = pm.getCompletionPresetByName(name);
            pushIfArray(presetObj?.extensions?.regex_scripts);
            pushIfArray(presetObj?.regex_scripts);
          }
          if (typeof pm.getSelectedPreset === 'function') {
            const selected = pm.getSelectedPreset();
            if (selected && typeof selected === 'object') {
              pushIfArray(selected?.extensions?.regex_scripts);
              pushIfArray(selected?.regex_scripts);
            }
          }
        }
      }

      // 2. Live Chat Completion settings (oai_settings.extensions.regex_scripts)
      pushIfArray(ctx?.chatCompletionSettings?.extensions?.regex_scripts);
      pushIfArray(ctx?.chatCompletionSettings?.regex_scripts);

      // 3. Extension-managed preset regex maps
      if (detectedName) {
        pushIfArray(ctx?.extensionSettings?.regex_presets?.[detectedName]);
        pushIfArray(ctx?.extensionSettings?.preset_regex?.[detectedName]);
      }

      // 4. TavernHelper / JS-Slash-Runner preset-scoped regex API fallback
      if (rawCandidates.length === 0 && typeof window !== 'undefined' && typeof window.TavernHelper?.getTavernRegexes === 'function') {
        try {
          const thList = window.TavernHelper.getTavernRegexes({ scope: 'preset', enable_state: 'enabled' });
          pushIfArray(thList);
        } catch (_) {}
      }
    } catch (e) {
      console.warn('[ST Vault] Failed to read active preset regex:', e);
    }

    return rawCandidates;
  }

  /**
   * Active Preset Regex Collector:
   * Inspects SillyTavern's active Preset / Prompt Manager / Scoped Preset Regex locations
   * without touching SillyTavern global regex (`ctx.extensionSettings.regex`).
   */
  function collectActivePresetRegex(ctx) {
    const detectedName = resolveActivePresetName(ctx);
    const presetGroup = detectedName || '当前预设';
    const rawCandidates = collectRawActivePresetRegexScripts(ctx, detectedName);

    const seen = new Set();
    const scripts = [];
    for (const raw of rawCandidates) {
      const normalized = normalizeRegexScript(raw, {
        fallbackName: '预设正则',
        defaultGroup: presetGroup,
        source: 'preset',
        presetName: presetGroup,
      });
      if (!normalized) continue;
      const sig = normalized.id
        ? `id:${normalized.id}`
        : `sig:${normalized.scriptName}\0${normalized.findRegex}\0${normalized.replaceString}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      scripts.push(normalized);
    }

    return {
      presetName: presetGroup,
      hasPresetName: Boolean(detectedName),
      scripts,
    };
  }

  function isPromptOnlyRule(r) {
    return Boolean(r && r.promptOnly === true && r.markdownOnly !== true);
  }

  /**
   * Normalize a single global/preset regex rule while preserving all original SillyTavern fields.
   * Always skips disabled rules; optionally keeps `promptOnly` rules so the modal can display
   * them unchecked by default with a subtle "仅提示词" badge.
   */
  function normalizeGlobalRegexRule(r, { allowPromptOnly = false, scope = 'global', presetName = '' } = {}) {
    if (!r || typeof r !== 'object') return null;

    const findRegex = r.findRegex ?? r.find_regex;
    if (typeof findRegex !== 'string' || !findRegex) return null;

    const disabled = r.disabled !== undefined
      ? Boolean(r.disabled)
      : (r.enabled !== undefined ? !Boolean(r.enabled) : false);

    let markdownOnly;
    let promptOnly;
    if (
      r.markdownOnly !== undefined ||
      r.markdown_only !== undefined ||
      r.promptOnly !== undefined ||
      r.prompt_only !== undefined
    ) {
      markdownOnly = Boolean(r.markdownOnly ?? r.markdown_only ?? false);
      promptOnly = Boolean(r.promptOnly ?? r.prompt_only ?? false);
    } else if (r.destination && typeof r.destination === 'object') {
      const disp = Boolean(r.destination.display);
      const prm = Boolean(r.destination.prompt);
      markdownOnly = disp && !prm;
      promptOnly = prm && !disp;
    } else {
      markdownOnly = false;
      promptOnly = false;
    }

    if (disabled) return null;
    if (!allowPromptOnly && promptOnly === true && markdownOnly !== true) return null;

    let placement;
    if (Array.isArray(r.placement)) {
      placement = [...r.placement];
    } else if (r.source && typeof r.source === 'object') {
      placement = [];
      if (r.source.user_input) placement.push(1);
      if (r.source.ai_output) placement.push(2);
      if (r.source.slash_command) placement.push(3);
      if (r.source.world_info) placement.push(5);
      if (placement.length === 0) placement = [2];
    } else {
      placement = [2];
    }

    const trimStrings = Array.isArray(r.trimStrings)
      ? [...r.trimStrings]
      : (Array.isArray(r.trim_strings) ? [...r.trim_strings] : []);

    const resolvedType = scope === 'preset' ? 'preset' : 'global';
    const resolvedPresetName = resolvedType === 'preset'
      ? String(presetName || r.presetName || '').trim()
      : '';

    const rule = {
      id: r.id ?? '',
      scriptName: r.scriptName ?? r.script_name ?? '',
      findRegex,
      replaceString: r.replaceString ?? r.replace_string ?? '',
      trimStrings,
      placement,
      disabled,
      markdownOnly,
      promptOnly,
      substituteRegex: r.substituteRegex ?? r.substitute_regex ?? 0,
      minDepth: r.minDepth ?? r.min_depth ?? null,
      maxDepth: r.maxDepth ?? r.max_depth ?? null,
      scope: resolvedType,
      sourceType: resolvedType,
    };

    // Preserve any original group-like metadata fields if present
    for (const key of ['group', 'groupName', 'folder', 'category', 'tag']) {
      if (typeof r[key] === 'string' && r[key].trim()) {
        rule[key] = r[key].trim();
      }
    }

    const explicitGroup = extractExplicitRegexGroup(r);
    const existingImportGroup = typeof r.importGroup === 'string' ? r.importGroup.trim() : '';
    const detectedRealGroup = explicitGroup && !isPlaceholderGroupLabel(explicitGroup) ? explicitGroup : '';

    if (detectedRealGroup) {
      rule.group = detectedRealGroup;
    }

    if (resolvedType === 'preset') {
      if (resolvedPresetName) {
        rule.presetName = resolvedPresetName;
      }
      rule.importGroup = detectedRealGroup || existingImportGroup || (
        resolvedPresetName ? `预设 · ${resolvedPresetName}` : '预设附加'
      );
    } else {
      rule.importGroup = detectedRealGroup || existingImportGroup || '全局正则';
    }

    return rule;
  }

  function isPlaceholderGroupLabel(label) {
    const clean = String(label || '').trim().toLowerCase();
    if (!clean) return true;
    return [
      'undefined', 'null', 'none', 'default', 'ungrouped', 'all',
      '默认', '默认分组', '未分组', '全部', '全局正则', '无分组',
    ].includes(clean);
  }

  function cleanDomGroupTitle(rawText) {
    let text = String(rawText || '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    // Strip trailing count badges like "(3)", "（12）", "[4]", "3 条"
    text = text
      .replace(/\s*[\(\[（【]\s*\d+\s*(?:条|项|个)?\s*[\)\]）】]\s*$/u, '')
      .replace(/\s+\d+\s*(?:条|项|个)\s*$/u, '')
      .trim();
    return text;
  }

  function extractDomFolderTitle(folderEl) {
    if (!folderEl) return '';
    // 1. Explicit data attributes on folder wrapper
    if (typeof folderEl.getAttribute === 'function') {
      for (const attr of ['data-group', 'data-folder', 'data-group-name', 'data-folder-name', 'data-category']) {
        const val = folderEl.getAttribute(attr);
        if (val && !isPlaceholderGroupLabel(val)) return val.trim();
      }
    }

    // 2. Header / summary element text (stripping buttons, inputs, counters, icons)
    const headerSelectors = [
      ':scope > summary',
      ':scope > .inline-drawer-header',
      ':scope > .regex-folder-header',
      ':scope > .regex-group-header',
      ':scope > .folder-header',
      ':scope > .group-header',
      'summary',
      '.folder-name',
      '.group-name',
      '.regex-folder-name',
      '.regex-group-name',
      '.inline-drawer-header b',
      '.inline-drawer-header span',
      '.title',
    ];
    for (const sel of headerSelectors) {
      let headerEl = null;
      try {
        headerEl = typeof folderEl.querySelector === 'function' ? folderEl.querySelector(sel) : null;
      } catch (_) {
        continue;
      }
      if (!headerEl) continue;

      let rawText = '';
      if (typeof headerEl.cloneNode === 'function') {
        const clone = headerEl.cloneNode(true);
        if (typeof clone.querySelectorAll === 'function') {
          clone.querySelectorAll('button, input, select, textarea, svg, i, .fa, .fa-solid, .fa-regular, .count, .badge, .menu_button').forEach(n => {
            if (typeof n.remove === 'function') n.remove();
          });
        }
        rawText = clone.textContent || '';
      } else {
        rawText = headerEl.textContent || '';
      }
      const cleaned = cleanDomGroupTitle(rawText);
      if (cleaned && !isPlaceholderGroupLabel(cleaned)) {
        return cleaned;
      }
    }
    return '';
  }

  /**
   * 3-Layer Global Regex Group Sniffer:
   * Layer 1: Direct fields on the rule object (group / folder / category / groupName / tag)
   * Layer 2: Dynamic scan of extension_settings & localStorage for third-party regex grouping plugins
   * Layer 3: DOM folder/details structure fallback inside SillyTavern's regex panel
   * Returns a Map keyed by rule.id (and `name:${scriptName}` for fallback lookup).
   */
  function buildGlobalRegexGroupMap(globalRules, ctx = null) {
    const groupMap = new Map();
    if (!Array.isArray(globalRules) || globalRules.length === 0) return groupMap;

    const knownIds = new Set();
    const knownNames = new Set();
    const nameToIds = new Map();

    for (const r of globalRules) {
      if (!r || typeof r !== 'object') continue;
      const id = r.id !== undefined && r.id !== null ? String(r.id).trim() : '';
      const name = String(r.scriptName || r.script_name || '').trim();
      if (id) knownIds.add(id);
      if (name) {
        knownNames.add(name);
        if (id) {
          if (!nameToIds.has(name)) nameToIds.set(name, []);
          nameToIds.get(name).push(id);
        }
      }
    }

    const assignGroup = (targetKey, rawLabel, isNameKey = false) => {
      const label = String(rawLabel || '').trim();
      if (!label || isPlaceholderGroupLabel(label)) return;
      if (isNameKey) {
        const nk = `name:${targetKey}`;
        if (!groupMap.has(nk)) groupMap.set(nk, label);
        const mappedIds = nameToIds.get(targetKey) || [];
        for (const id of mappedIds) {
          if (!groupMap.has(id)) groupMap.set(id, label);
        }
      } else {
        if (!groupMap.has(targetKey)) groupMap.set(targetKey, label);
      }
    };

    const matchMemberAndAssign = (member, label) => {
      if (typeof member === 'string') {
        const s = member.trim();
        if (!s) return false;
        if (knownIds.has(s)) {
          assignGroup(s, label, false);
          return true;
        }
        if (knownNames.has(s)) {
          assignGroup(s, label, true);
          return true;
        }
        return false;
      }
      if (member && typeof member === 'object') {
        let matched = false;
        for (const idField of ['id', 'scriptId', 'script_id', 'regexId', 'regex_id']) {
          const val = member[idField] !== undefined && member[idField] !== null ? String(member[idField]).trim() : '';
          if (val && knownIds.has(val)) {
            assignGroup(val, label, false);
            matched = true;
          }
        }
        for (const nameField of ['scriptName', 'script_name', 'name']) {
          const val = typeof member[nameField] === 'string' ? member[nameField].trim() : '';
          if (val && knownNames.has(val)) {
            assignGroup(val, label, true);
            matched = true;
          }
        }
        return matched;
      }
      return false;
    };

    // ---- Layer 1: Direct fields on each rule ----
    for (const r of globalRules) {
      if (!r || typeof r !== 'object') continue;
      const directGroup = extractExplicitRegexGroup(r);
      if (!directGroup || isPlaceholderGroupLabel(directGroup)) continue;
      const id = r.id !== undefined && r.id !== null ? String(r.id).trim() : '';
      const name = String(r.scriptName || r.script_name || '').trim();
      if (id) assignGroup(id, directGroup, false);
      if (name) assignGroup(name, directGroup, true);
    }

    // ---- Layer 2: Dynamic scan of extension_settings & localStorage ----
    const STRUCTURAL_KEYS_RE = /^(?:folders?|groups?|categories|tags?|items|scripts|rules|list|data|entries|presets|regex(?:es|Scripts)?|map|mapping|order|collapsed|settings|config)$/i;
    const PLUGIN_KEY_RE = /regex|group|folder|tag|cat/i;

    const extractLabelFromObj = (obj) => {
      if (!obj || typeof obj !== 'object') return '';
      for (const k of ['group', 'folder', 'groupName', 'folderName', 'category', 'tag', 'name', 'title', 'label']) {
        if (typeof obj[k] === 'string' && obj[k].trim() && !isPlaceholderGroupLabel(obj[k])) {
          return obj[k].trim();
        }
      }
      return '';
    };

    const scanContainer = (node, depth = 0, visited = new WeakSet()) => {
      if (!node || typeof node !== 'object' || depth > 5) return;
      if (visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        for (const entry of node) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const label = extractLabelFromObj(entry);
          const listCandidates = [
            entry.scripts,
            entry.ids,
            entry.regexIds,
            entry.scriptIds,
            entry.items,
            entry.list,
            entry.rules,
            entry.members,
          ];
          let consumedList = false;
          if (label) {
            for (const list of listCandidates) {
              if (!Array.isArray(list)) continue;
              for (const member of list) {
                if (matchMemberAndAssign(member, label)) {
                  consumedList = true;
                }
              }
            }
          }
          if (!consumedList) {
            scanContainer(entry, depth + 1, visited);
          }
        }
        return;
      }

      const entries = Object.entries(node);
      for (const [k, v] of entries) {
        const keyStr = String(k).trim();
        if (!keyStr) continue;

        // Pattern C: { [knownId | knownName]: "groupName" | { group / folder / name } }
        if (knownIds.has(keyStr) || knownNames.has(keyStr)) {
          const isNameOnly = !knownIds.has(keyStr);
          if (typeof v === 'string' && v.trim()) {
            assignGroup(keyStr, v.trim(), isNameOnly);
            continue;
          }
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            const label = extractLabelFromObj(v);
            if (label) {
              assignGroup(keyStr, label, isNameOnly);
              continue;
            }
          }
        }

        // Pattern B: { "GroupName": [id1, id2, ...] }
        if (Array.isArray(v)) {
          if (!STRUCTURAL_KEYS_RE.test(keyStr) && !isPlaceholderGroupLabel(keyStr)) {
            let matchedAny = false;
            for (const member of v) {
              if (matchMemberAndAssign(member, keyStr)) {
                matchedAny = true;
              }
            }
            if (matchedAny) continue;
          }
          scanContainer(v, depth + 1, visited);
          continue;
        }

        if (v && typeof v === 'object') {
          scanContainer(v, depth + 1, visited);
        }
      }
    };

    const pluginSources = [];
    const extSettingsList = [
      ctx?.extensionSettings,
      typeof window !== 'undefined' ? window.extension_settings : null,
    ].filter(s => s && typeof s === 'object');

    for (const extSettings of extSettingsList) {
      for (const [key, val] of Object.entries(extSettings)) {
        if (key === 'regex' || key === EXT_KEY) continue;
        if (!PLUGIN_KEY_RE.test(key)) continue;
        if (val && typeof val === 'object') {
          pluginSources.push(val);
        }
      }
    }

    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        const len = typeof localStorage.length === 'number' ? localStorage.length : 0;
        for (let i = 0; i < len; i++) {
          const lsKey = localStorage.key(i);
          if (!lsKey || !PLUGIN_KEY_RE.test(lsKey)) continue;
          const rawVal = localStorage.getItem(lsKey);
          if (typeof rawVal !== 'string') continue;
          const trimmed = rawVal.trim();
          if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object') {
              pluginSources.push(parsed);
            }
          } catch (_) {}
        }
      }
    } catch (_) {}

    const visited = new WeakSet();
    for (const src of pluginSources) {
      try {
        scanContainer(src, 0, visited);
      } catch (_) {}
    }

    // ---- Layer 3: DOM folder/details structure fallback ----
    try {
      if (typeof document !== 'undefined' && document) {
        const rootSelectors = ['#saved_regex_scripts', '#global_regex_scripts', '#regex_container'];
        const roots = rootSelectors
          .map(sel => (typeof document.querySelector === 'function' ? document.querySelector(sel) : null))
          .filter(Boolean);

        if (roots.length > 0) {
          const allUnmapped = globalRules.filter(r => {
            const id = r?.id !== undefined && r?.id !== null ? String(r.id).trim() : '';
            const name = String(r?.scriptName || r?.script_name || '').trim();
            return (!id || !groupMap.has(id)) && (!name || !groupMap.has(`name:${name}`));
          });

          if (allUnmapped.length > 0) {
            const findNodeForId = (root, targetId) => {
              if (!targetId || typeof root.querySelectorAll !== 'function') return null;
              const candidates = root.querySelectorAll('[id], [data-id], [data-script-id], [data-regex-id]');
              for (const el of candidates) {
                if (
                  el.id === targetId ||
                  (typeof el.getAttribute === 'function' && (
                    el.getAttribute('data-id') === targetId ||
                    el.getAttribute('data-script-id') === targetId ||
                    el.getAttribute('data-regex-id') === targetId
                  ))
                ) {
                  return el;
                }
              }
              return null;
            };

            const isFolderContainer = (el) => {
              if (!el || el.nodeType !== 1) return false;
              const tag = String(el.tagName || '').toUpperCase();
              if (tag === 'DETAILS') return true;
              const cls = typeof el.className === 'string' ? el.className : '';
              if (/(?:^|\s)(?:regex-folder|regex-group|regex_folder|regex_group|inline-drawer|folder-container|group-container)(?:\s|$)/i.test(cls)) {
                return true;
              }
              if (typeof el.getAttribute === 'function') {
                if (el.getAttribute('data-group') || el.getAttribute('data-folder') || el.getAttribute('data-category')) {
                  return true;
                }
              }
              return false;
            };

            for (const r of allUnmapped) {
              const id = r?.id !== undefined && r?.id !== null ? String(r.id).trim() : '';
              const name = String(r?.scriptName || r?.script_name || '').trim();
              if (!id) continue;

              for (const root of roots) {
                const node = findNodeForId(root, id);
                if (!node) continue;
                let cur = node.parentElement || node.parentNode;
                while (cur && cur !== root && cur !== document.body) {
                  if (isFolderContainer(cur)) {
                    const folderTitle = extractDomFolderTitle(cur);
                    if (folderTitle) {
                      assignGroup(id, folderTitle, false);
                      if (name) assignGroup(name, folderTitle, true);
                      break;
                    }
                  }
                  cur = cur.parentElement || cur.parentNode;
                }
                if (groupMap.has(id)) break;
              }
            }
          }
        }
      }
    } catch (_) {}

    return groupMap;
  }

  function deduplicateGlobalRegexRules(rules) {
    const seenIds = new Set();
    const seenSigs = new Set();
    const result = [];

    for (const rule of rules) {
      if (!rule || typeof rule !== 'object') continue;
      if (rule.id && seenIds.has(rule.id)) continue;
      const sig = `${rule.scriptName}\0${rule.findRegex}\0${rule.replaceString}\0${JSON.stringify(rule.placement)}\0${JSON.stringify(rule.trimStrings)}\0${rule.markdownOnly}\0${rule.promptOnly}\0${rule.substituteRegex}\0${rule.minDepth}\0${rule.maxDepth}`;
      if (seenSigs.has(sig)) continue;

      if (rule.id) seenIds.add(rule.id);
      seenSigs.add(sig);
      result.push(rule);
    }

    return result;
  }

  /**
   * Collect enabled global regexes strictly from `ctx.extensionSettings.regex`
   * (with TavernHelper global scope fallback), enriched with 3-layer group detection.
   */
  function collectActiveGlobalRegexesOnly(ctx, { includePromptOnly = true } = {}) {
    const rawCandidates = [];

    try {
      const globalList = ctx?.extensionSettings?.regex;
      if (Array.isArray(globalList)) {
        rawCandidates.push(...globalList);
      } else if (typeof window !== 'undefined' && typeof window.TavernHelper?.getTavernRegexes === 'function') {
        try {
          const thGlobal = window.TavernHelper.getTavernRegexes({ scope: 'global', enable_state: 'enabled' });
          if (Array.isArray(thGlobal)) rawCandidates.push(...thGlobal);
        } catch (_) {}
      }
    } catch (e) {
      console.warn('[ST Vault] Failed to read active global regexes:', e);
    }

    const groupMap = buildGlobalRegexGroupMap(rawCandidates, ctx);

    const normalizedList = [];
    for (const raw of rawCandidates) {
      const rule = normalizeGlobalRegexRule(raw, { allowPromptOnly: includePromptOnly, scope: 'global' });
      if (!rule) continue;
      const idKey = rule.id ? String(rule.id).trim() : '';
      const nameKey = rule.scriptName ? `name:${String(rule.scriptName).trim()}` : '';
      const sniffedGroup = (idKey && groupMap.get(idKey)) || (nameKey && groupMap.get(nameKey)) || '';
      if (sniffedGroup && !isPlaceholderGroupLabel(sniffedGroup)) {
        rule.group = sniffedGroup;
        rule.importGroup = sniffedGroup;
      }
      normalizedList.push(rule);
    }

    return deduplicateGlobalRegexRules(normalizedList);
  }

  /**
   * Merge user-selected global regexes (`sourceType: 'global'`) and preset regexes (`sourceType: 'preset'`)
   * into the exported top-level `global_regexes` array with deduplication.
   */
  function mergeGlobalAndPresetRegexes(selectedGlobalList = [], selectedPresetList = [], activePresetName = '') {
    const combined = [];

    for (const item of selectedGlobalList || []) {
      const rule = normalizeGlobalRegexRule(item, { allowPromptOnly: true, scope: 'global' });
      if (rule) combined.push(rule);
    }

    for (const item of selectedPresetList || []) {
      const presetLabel = String(item?.presetName || activePresetName || '').trim();
      const rule = normalizeGlobalRegexRule(item, {
        allowPromptOnly: true,
        scope: 'preset',
        presetName: presetLabel,
      });
      if (rule) combined.push(rule);
    }

    return deduplicateGlobalRegexRules(combined);
  }

  /**
   * Detect the 0-based index of the floor currently being read inside SillyTavern's `#chat` container.
   * - Prefers the visible `.mes[mesid]` covering the reading anchor (35%–40% down the visible viewport, using 37.5%).
   * - If the anchor sits in a gap, picks the `.mes[mesid]` with the largest visible height ratio.
   * - Falls back to the latest floor (`Math.max(0, chat.length - 1)`) if no `.mes` is visible.
   */
  function detectCurrentVisibleFloorIndex(ctx) {
    const total = Array.isArray(ctx?.chat) ? ctx.chat.length : 0;
    const fallback = Math.max(0, total - 1);

    try {
      const chatEl = document.getElementById('chat');
      if (!chatEl || typeof chatEl.querySelectorAll !== 'function') return fallback;
      const nodes = Array.from(chatEl.querySelectorAll('.mes[mesid]'));
      if (nodes.length === 0) return fallback;

      const winH = (typeof window !== 'undefined' && window.innerHeight > 0) ? window.innerHeight : 800;
      const cRect = typeof chatEl.getBoundingClientRect === 'function'
        ? chatEl.getBoundingClientRect()
        : { top: 0, bottom: winH };
      const viewTop = Math.max(0, cRect.top);
      const viewBottom = Math.min(winH, cRect.bottom > viewTop ? cRect.bottom : winH);
      const viewHeight = viewBottom - viewTop;
      if (viewHeight <= 0) return fallback;

      const anchorY = viewTop + viewHeight * 0.375;
      let anchorCandidate = null;
      let bestRatioCandidate = null;

      for (const node of nodes) {
        const rawId = node.getAttribute ? node.getAttribute('mesid') : node.dataset?.mesid;
        const mesId = parseInt(rawId, 10);
        if (!Number.isInteger(mesId) || mesId < 0) continue;
        if (total > 0 && mesId >= total) continue;
        if (typeof node.getBoundingClientRect !== 'function') continue;

        const rect = node.getBoundingClientRect();
        if (!rect || rect.height <= 0) continue;

        const visTop = Math.max(rect.top, viewTop);
        const visBottom = Math.min(rect.bottom, viewBottom);
        const visHeight = visBottom - visTop;
        if (visHeight <= 0) continue;

        if (rect.top <= anchorY && rect.bottom >= anchorY) {
          anchorCandidate = mesId;
          break;
        }

        const denom = Math.max(1, Math.min(rect.height, viewHeight));
        const ratio = visHeight / denom;
        if (
          !bestRatioCandidate ||
          ratio > bestRatioCandidate.ratio ||
          (ratio === bestRatioCandidate.ratio && visHeight > bestRatioCandidate.visHeight)
        ) {
          bestRatioCandidate = { mesId, ratio, visHeight };
        }
      }

      if (anchorCandidate !== null) return anchorCandidate;
      if (bestRatioCandidate !== null) return bestRatioCandidate.mesId;
    } catch (_) {}

    return fallback;
  }

  function makeFloorSnippet(mes) {
    const clean = String(mes || '')
      .replace(/<(?:thinking|cot|thought)>[\s\S]*?<\/(?:thinking|cot|thought)>/gi, '[思维链] ')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return '（空消息）';
    return clean.length > 56 ? clean.slice(0, 56) + '…' : clean;
  }

  /* -------------------- Per-Character Recent Group History -------------------- */
  function normalizeCharGroupKey(charName) {
    return String(charName || '').trim() || 'Character';
  }

  function getRecentGroupsForChar(charName) {
    const cfg = getSettings();
    const map = (cfg.recentGroupsByChar && typeof cfg.recentGroupsByChar === 'object')
      ? cfg.recentGroupsByChar
      : {};
    const key = normalizeCharGroupKey(charName);
    const list = map[key];
    if (!Array.isArray(list)) return [];
    return list.filter(g => typeof g === 'string' && g.trim() && g.trim() !== '默认分组');
  }

  function rememberRecentGroup(charName, groupName) {
    const clean = String(groupName || '').trim();
    if (!clean || clean === '默认分组') return;
    const cfg = getSettings();
    const key = normalizeCharGroupKey(charName);
    const map = (cfg.recentGroupsByChar && typeof cfg.recentGroupsByChar === 'object')
      ? { ...cfg.recentGroupsByChar }
      : {};
    const prev = Array.isArray(map[key]) ? map[key] : [];
    map[key] = [clean, ...prev.filter(g => g !== clean)].slice(0, 20);
    saveSettings({ recentGroupsByChar: map });
  }

  function removeRecentGroup(charName, groupName) {
    const clean = String(groupName || '').trim();
    if (!clean) return;
    const cfg = getSettings();
    const key = normalizeCharGroupKey(charName);
    const map = (cfg.recentGroupsByChar && typeof cfg.recentGroupsByChar === 'object')
      ? { ...cfg.recentGroupsByChar }
      : {};
    const prev = Array.isArray(map[key]) ? map[key] : [];
    map[key] = prev.filter(g => g !== clean);
    saveSettings({ recentGroupsByChar: map });
  }

  function finalizeRegexListForExport(list, charName) {
    if (!Array.isArray(list) || list.length === 0) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const copy = { ...raw };
      const hasExplicit = Boolean(copy._hasExplicitGroup);
      delete copy._hasExplicitGroup;

      if (copy.source !== 'preset' && !hasExplicit) {
        copy.group = charName;
        copy.groupName = charName;
      } else if (copy.group && !copy.groupName) {
        copy.groupName = copy.group;
      } else if (copy.groupName && !copy.group) {
        copy.group = copy.groupName;
      }

      const sig = `${copy.source || 'character'}::${copy.group || ''}::${copy.id || `${copy.scriptName}\0${copy.findRegex}\0${copy.replaceString}`}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(copy);
    }
    return out;
  }

  function isPlainNonEmptyObject(val) {
    return Boolean(val) && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0;
  }

  function cloneJsonSafe(val) {
    if (!isPlainNonEmptyObject(val)) return null;
    try {
      const cloned = JSON.parse(JSON.stringify(val));
      return isPlainNonEmptyObject(cloned) ? cloned : null;
    } catch (_) {
      try {
        const shallow = {};
        for (const [k, v] of Object.entries(val)) {
          if (typeof v !== 'function' && v !== undefined) {
            shallow[k] = v;
          }
        }
        return Object.keys(shallow).length > 0 ? shallow : null;
      } catch (__) {
        return null;
      }
    }
  }

  /**
   * Extract MVU / TavernHelper per-message variable snapshot.
   * - Array (swipe-indexed): prefers msg.variables[swipeId], falling back to the last non-empty entry.
   * - Plain object: deep-clones directly.
   * - Absent or empty: returns undefined so plain-text archives stay clean.
   */
  function extractMessageVariablesSnapshot(msg, swipeId) {
    const rawVars = msg?.variables;
    if (!rawVars || typeof rawVars !== 'object') return undefined;

    if (Array.isArray(rawVars)) {
      const resolvedSwipeId = typeof swipeId === 'number' && Number.isInteger(swipeId) && swipeId >= 0
        ? swipeId
        : (typeof msg?.swipe_id === 'number' && Number.isInteger(msg.swipe_id) && msg.swipe_id >= 0 ? msg.swipe_id : 0);

      const primary = cloneJsonSafe(rawVars[resolvedSwipeId]);
      if (primary) return primary;

      for (let i = rawVars.length - 1; i >= 0; i--) {
        const fallback = cloneJsonSafe(rawVars[i]);
        if (fallback) return fallback;
      }
      return undefined;
    }

    return cloneJsonSafe(rawVars) || undefined;
  }

  /**
   * Extract full swipe-indexed MVU / TavernHelper variable array from msg.variables.
   * Aligns 1:1 with exported `swipes` indices so switching or deleting individual swipes
   * in ST Vault never shifts MVU state across pages. Returns undefined if absent or all empty.
   */
  function extractSwipeVariablesSnapshot(msg, swipesLength) {
    const rawVars = msg?.variables;
    if (!Array.isArray(rawVars) || rawVars.length === 0) return undefined;

    const targetLen = Math.max(
      rawVars.length,
      typeof swipesLength === 'number' && Number.isInteger(swipesLength) && swipesLength > 0
        ? swipesLength
        : 0
    );

    let hasNonEmpty = false;
    const clonedArray = new Array(targetLen);
    for (let i = 0; i < targetLen; i++) {
      const cloned = i < rawVars.length ? cloneJsonSafe(rawVars[i]) : null;
      if (cloned) hasNonEmpty = true;
      clonedArray[i] = cloned;
    }

    return hasNonEmpty ? clonedArray : undefined;
  }

  /**
   * Extract chat-level MVU / TavernHelper variable snapshot from context.chatMetadata.variables.
   */
  function extractChatVariablesSnapshot(ctx) {
    return cloneJsonSafe(ctx?.chatMetadata?.variables) || undefined;
  }

  /**
   * Build v2 `st_vault_package` JSON strictly conforming to PLAN.md protocol.
   */
  async function buildV2ArchivePackage({
    ctx,
    customTitle,
    fallbackTitle,
    targetCharName,
    targetGroup,
    selectedFloorIndices, // 0-based ascending array
    selectedRegexList,
    selectedGlobalRegexList,
    selectedPresetRegexList,
    activePresetName,
  }) {
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
      throw new Error('当前对话为空，没有可保存的楼层');
    }
    if (!Array.isArray(selectedFloorIndices) || selectedFloorIndices.length === 0) {
      throw new Error('请至少勾选 1 层要保存的对话');
    }

    const cfg = getSettings();
    const charName = String(targetCharName || ctx.name2 || 'Character').trim() || 'Character';
    const userName = String(ctx.name1 || 'User').trim() || 'User';
    const cleanGroup = String(targetGroup || '').trim();
    const finalGroup = (!cleanGroup || cleanGroup === '默认分组') ? null : cleanGroup;

    const sortedZeroBased = [...new Set(selectedFloorIndices)]
      .filter(i => i >= 0 && i < ctx.chat.length)
      .sort((a, b) => a - b);

    const selectedFloors = sortedZeroBased.map(i => i + 1); // 1-based ascending
    const dateTag = new Date().toLocaleDateString('zh-CN');
    const title = String(customTitle || '').trim()
      || String(fallbackTitle || '').trim()
      || `${charName} · 已选 ${selectedFloors.length} 楼 (${dateTag})`;

    const charAvatar = cfg.includeAvatarThumb ? await captureCharacterAvatarThumb() : '';

    const messages = sortedZeroBased.map(idx => {
      const m = ctx.chat[idx];
      const swipeId = typeof m.swipe_id === 'number' && Number.isInteger(m.swipe_id) && m.swipe_id >= 0
        ? m.swipe_id
        : 0;
      const swipes = Array.isArray(m.swipes) && m.swipes.length > 0 ? m.swipes : [m.mes || ''];
      const msgVariables = extractMessageVariablesSnapshot(m, swipeId);
      const swipeVariables = extractSwipeVariablesSnapshot(m, swipes.length);
      const topReasoning = (m.extra && typeof m.extra.reasoning === 'string' && m.extra.reasoning)
        ? m.extra.reasoning
        : (typeof m.reasoning === 'string' && m.reasoning ? m.reasoning : '');
      let exportedSwipeInfo;
      if (Array.isArray(m.swipe_info) && m.swipe_info.length > 0) {
        let hasSwipeReasoning = false;
        const slimInfo = new Array(Math.max(m.swipe_info.length, swipes.length)).fill(null);
        for (let si = 0; si < m.swipe_info.length; si++) {
          const entry = m.swipe_info[si];
          const sr = entry && entry.extra && typeof entry.extra.reasoning === 'string' && entry.extra.reasoning
            ? entry.extra.reasoning
            : '';
          if (sr) {
            hasSwipeReasoning = true;
            slimInfo[si] = { extra: { reasoning: sr } };
          }
        }
        if (hasSwipeReasoning) {
          exportedSwipeInfo = slimInfo;
        }
      }
      const exportedMsg = {
        floorIndex: idx + 1,
        name: m.name || (m.is_user ? userName : charName),
        is_user: Boolean(m.is_user),
        send_date: m.send_date || '',
        swipe_id: swipeId,
        swipes,
        mes: m.mes || '',
        extra: topReasoning ? { reasoning: topReasoning } : undefined,
      };
      if (exportedSwipeInfo) {
        exportedMsg.swipe_info = exportedSwipeInfo;
      }
      if (msgVariables) {
        exportedMsg.variables = msgVariables;
      }
      if (swipeVariables) {
        exportedMsg.swipe_variables = swipeVariables;
      }
      return exportedMsg;
    });

    const charRegex = finalizeRegexListForExport(selectedRegexList || [], charName);
    const globalRegexes = mergeGlobalAndPresetRegexes(
      selectedGlobalRegexList || [],
      selectedPresetRegexList || [],
      activePresetName || ''
    );
    const chatVariables = extractChatVariablesSnapshot(ctx);

    const payload = {
      type: 'st_vault_package',
      version: 2,
      exportedAt: new Date().toISOString(),
      title,
      targetCharacter: {
        name: charName,
        avatar: charAvatar,
      },
      targetGroup: finalGroup,
      userName,
      selectedFloors,
      messages,
      characterRegex: charRegex,
      global_regexes: globalRegexes,
      activePresetName: activePresetName || undefined,
    };

    if (chatVariables) {
      payload.chat_variables = chatVariables;
    }

    return { payload, sortedZeroBased };
  }

  function triggerFileDownload(payload) {
    const safeTitle = (payload.title || 'st-archive').replace(/[\\/:*?"<>|]/g, '_');
    const filename = `${safeTitle}.stbox.json`;
    const jsonStr = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 500);
    return filename;
  }

  async function maybeRemoveSelectedFloors(ctx, sortedZeroBased) {
    const cfg = getSettings();
    if (!cfg.deleteAfterPush || !sortedZeroBased.length) return;
    const ok = window.confirm(`已成功送入归档箱！是否从当前酒馆对话中移除已勾选的这 ${sortedZeroBased.length} 层楼？`);
    if (!ok) return;

    for (let i = sortedZeroBased.length - 1; i >= 0; i--) {
      ctx.chat.splice(sortedZeroBased[i], 1);
    }
    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    if (typeof ctx.reloadCurrentChat === 'function') await ctx.reloadCurrentChat();
    notify('info', `已从酒馆当前对话清理 ${sortedZeroBased.length} 层楼`);
  }

  async function executeSaveAction({ modalParams, forceFileDownload = false }) {
    const ctx = getCtx();
    try {
      const { payload, sortedZeroBased } = await buildV2ArchivePackage({ ctx, ...modalParams });
      rememberRecentGroup(payload.targetCharacter.name, payload.targetGroup);

      const groupLabel = payload.targetGroup || '默认分组';
      const charRxCount = Array.isArray(payload.characterRegex) ? payload.characterRegex.length : 0;
      const globalAndPresetRxCount = Array.isArray(payload.global_regexes) ? payload.global_regexes.length : 0;
      const rxSummary = `局部正则 ${charRxCount} 条 / 全局与预设正则 ${globalAndPresetRxCount} 条`;

      if (forceFileDownload) {
        const fname = triggerFileDownload(payload);
        notify(
          'success',
          `已导出「${fname}」（${payload.targetCharacter.name} / ${groupLabel}，${payload.messages.length} 楼，${rxSummary}）`
        );
        closeArchiveModal();
        return;
      }

      const cfg = getSettings();
      const base = (cfg.endpoint || 'http://127.0.0.1:9527').replace(/\/+$/, '');

      try {
        const resp = await fetch(`${base}/api/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!resp.ok) {
          throw new Error(`服务端返回 HTTP ${resp.status}`);
        }
        notify(
          'success',
          `已直传归档箱 App：「${payload.title}」→ ${payload.targetCharacter.name}/${groupLabel}（${payload.messages.length} 楼，${rxSummary}）`
        );
        closeArchiveModal();
        await maybeRemoveSelectedFloors(ctx, sortedZeroBased);
      } catch (netErr) {
        console.warn('[ST Vault] Local App push failed, falling back to file download:', netErr);
        const fname = triggerFileDownload(payload);
        notify(
          'warning',
          `直传本机 App 失败（${netErr.message || '请确认 App 内已开启本地接收端口'}），已回退导出「${fname}」（${rxSummary}）`
        );
        closeArchiveModal();
      }
    } catch (err) {
      notify('error', `保存失败：${err.message || '未知错误'}`);
    }
  }

  /* -------------------- Visual Floor-Picker Save Modal -------------------- */
  function closeArchiveModal() {
    const backdrop = document.getElementById('stv-modal-backdrop');
    if (backdrop) backdrop.classList.remove('open');
  }

  function openArchiveModal() {
    const ctx = getCtx();
    // Always read the full in-memory ctx.chat array (never truncated DOM .mes nodes)
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (chat.length === 0) {
      notify('error', '当前没有打开的聊天记录，或对话为空');
      return;
    }

    const cfg = getSettings();
    const total = chat.length;
    const charName = ctx.name2 || 'Character';
    const userName = ctx.name1 || 'User';
    const capturedRegex = collectCharacterScopedRegexOnly(ctx, charName);
    const globalRegexScripts = collectActiveGlobalRegexesOnly(ctx, { includePromptOnly: true });
    const presetRegexInfo = collectActivePresetRegex(ctx);
    const presetRegexScripts = presetRegexInfo.scripts;
    const defaultTitle = `${charName} · ${new Date().toLocaleDateString('zh-CN')}`;
    const activeTheme = ['light', 'dark', 'auto'].includes(cfg.panelTheme) ? cfg.panelTheme : 'auto';

    let backdrop = document.getElementById('stv-modal-backdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'stv-modal-backdrop';
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeArchiveModal();
      });
    }
    applyThemeToElement(backdrop);

    // Default: auto-select currently visible floor in #chat (falling back to latest floor)
    const currentFloorIdx = detectCurrentVisibleFloorIndex(ctx);
    const selectedSet = new Set([currentFloorIdx]);
    // Default check only display-rendering rules; leave promptOnly-only rules unchecked
    const selectedRegexIdx = new Set(
      capturedRegex.map((r, i) => (isPromptOnlyRule(r) ? -1 : i)).filter(i => i >= 0)
    );
    const selectedGlobalRegexIdx = new Set(
      globalRegexScripts.map((r, i) => (isPromptOnlyRule(r) ? -1 : i)).filter(i => i >= 0)
    );
    const selectedPresetRegexIdx = new Set(
      presetRegexScripts.map((r, i) => (isPromptOnlyRule(r) ? -1 : i)).filter(i => i >= 0)
    );

    const includeGlobalOnOpen = cfg.includeGlobalRegex !== false;
    const includePresetOnOpen = Boolean(cfg.includePresetRegex);
    let isGlobalListExpanded = true;
    let isPresetListExpanded = false; // Default collapsed so mobile modal stays compact

    // Lightweight pagination window: render latest FLOOR_PAGE_SIZE floors first,
    // expanding earlier if needed so the currently viewed floor is always visible.
    let visibleStartIdx = Math.max(0, Math.min(total - FLOOR_PAGE_SIZE, currentFloorIdx - 10));

    const buildRegexRowHtml = ({ r, idx, chkClass, dataAttr, checked, tagText }) => {
      const promptOnly = isPromptOnlyRule(r);
      const displayName = r.scriptName || '正则脚本';
      return `
        <label class="stv-regex-row ${promptOnly ? 'is-prompt-only' : ''}">
          <input type="checkbox" class="${chkClass}" ${dataAttr}="${idx}" ${checked ? 'checked' : ''} />
          <span class="stv-rx-name">${escapeHtml(displayName)}</span>
          ${promptOnly ? '<span class="stv-rx-prompt-tag">仅提示词</span>' : ''}
          ${tagText ? `<span class="stv-rx-group-tag">${escapeHtml(tagText)}</span>` : ''}
        </label>
      `;
    };

    const regexHtml = capturedRegex.length > 0
      ? capturedRegex.map((r, i) => buildRegexRowHtml({
          r,
          idx: i,
          chkClass: 'stv-rx-chk',
          dataAttr: 'data-rx-idx',
          checked: selectedRegexIdx.has(i),
          tagText: r.group || '',
        })).join('')
      : `<div class="stv-regex-empty">当前角色卡未绑定启用的局部正则（已自动排除全局正则）</div>`;

    const globalRegexHtml = globalRegexScripts.length > 0
      ? globalRegexScripts.map((r, i) => buildRegexRowHtml({
          r,
          idx: i,
          chkClass: 'stv-global-rx-chk',
          dataAttr: 'data-global-rx-idx',
          checked: selectedGlobalRegexIdx.has(i),
          tagText: r.group || '未分组/全局',
        })).join('')
      : `<div class="stv-regex-empty">当前未检测到启用的全局正则</div>`;

    const presetRegexHtml = presetRegexScripts.length > 0
      ? presetRegexScripts.map((r, i) => buildRegexRowHtml({
          r,
          idx: i,
          chkClass: 'stv-preset-rx-chk',
          dataAttr: 'data-preset-rx-idx',
          checked: selectedPresetRegexIdx.has(i),
          tagText: r.group || (presetRegexInfo.hasPresetName ? `预设 · ${presetRegexInfo.presetName}` : '预设附加'),
        })).join('')
      : `<div class="stv-regex-empty">当前激活预设「${escapeHtml(presetRegexInfo.presetName)}」未检测到启用的正则脚本</div>`;

    backdrop.innerHTML = `
      <div class="stv-modal" role="dialog" aria-modal="true">
        <div class="stv-modal-header">
          <h3>保存到酒馆归档箱</h3>
          <div class="stv-header-right">
            <div class="stv-theme-switch" role="group" aria-label="面板主题">
              <button type="button" class="stv-theme-opt ${activeTheme === 'light' ? 'active' : ''}" data-theme-mode="light" title="日间纸质风">日间</button>
              <button type="button" class="stv-theme-opt ${activeTheme === 'dark' ? 'active' : ''}" data-theme-mode="dark" title="夜间低眩光风">夜间</button>
              <button type="button" class="stv-theme-opt ${activeTheme === 'auto' ? 'active' : ''}" data-theme-mode="auto" title="跟随酒馆当前主题">跟随酒馆</button>
            </div>
            <button type="button" class="stv-close-btn" id="stv-m-close" aria-label="关闭">✕</button>
          </div>
        </div>

        <div class="stv-modal-body">
          <div class="stv-field">
            <label for="stv-m-title">记录名称（留空则自动使用默认名称）</label>
            <input id="stv-m-title" class="stv-input" type="text" value="" placeholder="${escapeHtml(defaultTitle)}" autocomplete="off" />
          </div>

          <div class="stv-field-grid">
            <div class="stv-field">
              <label for="stv-m-char">目标角色</label>
              <input id="stv-m-char" class="stv-input" type="text" value="${escapeHtml(charName)}" placeholder="角色名" autocomplete="off" />
            </div>
            <div class="stv-field stv-group-field">
              <label for="stv-m-group">目标保存分组（留空 = 默认分组）</label>
              <div class="stv-group-combobox" id="stv-group-combobox">
                <input id="stv-m-group" class="stv-input stv-group-input" type="text" value="${escapeHtml(cfg.defaultGroup || '')}" placeholder="默认分组" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="stv-group-dropdown" />
                <button type="button" class="stv-group-toggle" id="stv-group-toggle" aria-label="展开历史分组" title="展开/收起该角色的历史分组">
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M4 6l4 4 4-4"></path>
                  </svg>
                </button>
                <div class="stv-group-dropdown" id="stv-group-dropdown" role="listbox" aria-label="该角色的历史保存分组"></div>
              </div>
            </div>
          </div>

          <!-- Full-Chat Visual Floor Picker -->
          <div class="stv-section-box">
            <div class="stv-section-bar">
              <span>选择楼层：<strong id="stv-m-count">已选 1 / 共 ${total} 楼</strong></span>
              <div class="stv-jump-box">
                <input id="stv-jump-input" class="stv-jump-input" type="number" min="1" max="${total}" placeholder="楼层 1-${total}" />
                <button type="button" class="stv-pill-btn" id="stv-jump-btn">跳转</button>
              </div>
            </div>
            <div class="stv-floor-tools">
              <div class="stv-quick-pills">
                <button type="button" class="stv-pill-btn" id="stv-q-latest">仅最新楼</button>
                <button type="button" class="stv-pill-btn" id="stv-q-last5">最近5楼</button>
                <button type="button" class="stv-pill-btn" id="stv-q-all">全选 (${total})</button>
                <button type="button" class="stv-pill-btn" id="stv-q-none">清空</button>
              </div>
              <span style="font-size:11.5px; color:var(--stv-text-muted);" id="stv-range-hint"></span>
            </div>
            <div class="stv-floor-list" id="stv-m-floor-list"></div>
          </div>

          <!-- Captured Character-Scoped, Global & Active Preset Regex Summary & Checklist -->
          <div class="stv-section-box">
            <div class="stv-section-bar">
              <span>角色卡局部正则：<strong>${capturedRegex.length} 条</strong>（自动归入角色分组）</span>
              <label class="stv-inline-check">
                <input type="checkbox" id="stv-m-inc-rx" ${cfg.includeRegexSnapshot ? 'checked' : ''} />
                <span>随附导入</span>
              </label>
            </div>
            <div class="stv-regex-list ${capturedRegex.length > 5 ? 'is-capped' : ''}" id="stv-m-rx-list" style="display:${cfg.includeRegexSnapshot ? 'flex' : 'none'};">
              ${regexHtml}
            </div>

            <div class="stv-section-bar stv-section-subbar">
              <span>全局正则：<strong>${globalRegexScripts.length} 条</strong>${globalRegexScripts.length > 0 ? '（自动归入全局分组）' : ''}</span>
              <div class="stv-section-actions">
                ${globalRegexScripts.length > 0 ? `<button type="button" class="stv-rx-fold-btn" id="stv-m-global-fold">收起</button>` : ''}
                <label class="stv-inline-check">
                  <input type="checkbox" id="stv-m-inc-global-rx" ${includeGlobalOnOpen ? 'checked' : ''} />
                  <span>随附导入</span>
                </label>
              </div>
            </div>
            <div class="stv-regex-list ${globalRegexScripts.length > 5 ? 'is-capped' : ''}" id="stv-m-global-rx-list" style="display:${includeGlobalOnOpen && isGlobalListExpanded ? 'flex' : 'none'};">
              ${globalRegexHtml}
            </div>

            <div class="stv-section-bar stv-section-subbar">
              <span>当前预设「${escapeHtml(presetRegexInfo.presetName)}」：<strong>${presetRegexScripts.length} 条</strong></span>
              <div class="stv-section-actions">
                <button type="button" class="stv-rx-fold-btn" id="stv-m-preset-fold">展开挑选</button>
                <label class="stv-inline-check">
                  <input type="checkbox" id="stv-m-inc-preset-rx" ${includePresetOnOpen ? 'checked' : ''} />
                  <span>同步当前预设正则</span>
                </label>
              </div>
            </div>
            <div class="stv-regex-list ${presetRegexScripts.length > 5 ? 'is-capped' : ''}" id="stv-m-preset-rx-list" style="display:none;">
              ${presetRegexHtml}
            </div>
          </div>
        </div>

        <div class="stv-modal-footer">
          <button type="button" class="stv-btn" id="stv-m-cancel">取消</button>
          <button type="button" class="stv-btn" id="stv-m-download">导出 .stbox.json</button>
          <button type="button" class="stv-btn stv-btn-primary" id="stv-m-push">直传归档箱 App</button>
        </div>
      </div>
    `;

    backdrop.classList.add('open');

    const modalEl = backdrop.querySelector('.stv-modal');
    const charInput = backdrop.querySelector('#stv-m-char');
    const groupCombobox = backdrop.querySelector('#stv-group-combobox');
    const groupInput = backdrop.querySelector('#stv-m-group');
    const groupToggleBtn = backdrop.querySelector('#stv-group-toggle');
    const groupDropdown = backdrop.querySelector('#stv-group-dropdown');
    const floorListEl = backdrop.querySelector('#stv-m-floor-list');
    const countEl = backdrop.querySelector('#stv-m-count');
    const rangeHintEl = backdrop.querySelector('#stv-range-hint');

    /* -------------------- Custom Per-Character Group Combobox -------------------- */
    let isDropdownOpen = false;
    let isFiltering = false;

    const renderGroupDropdown = () => {
      const activeChar = charInput.value;
      const charKeyLabel = normalizeCharGroupKey(activeChar);
      const allGroups = getRecentGroupsForChar(activeChar);
      const query = groupInput.value.trim();
      const filtered = (isFiltering && query)
        ? allGroups.filter(g => g.toLowerCase().includes(query.toLowerCase()))
        : allGroups;

      if (allGroups.length === 0) {
        groupDropdown.innerHTML = `<div class="stv-group-empty">「${escapeHtml(charKeyLabel)}」暂无历史分组，直接输入即可新建</div>`;
        return;
      }

      if (filtered.length === 0) {
        groupDropdown.innerHTML = `<div class="stv-group-empty">无匹配历史分组，将新建「${escapeHtml(query)}」</div>`;
        return;
      }

      groupDropdown.innerHTML = filtered.map(g => `
        <div class="stv-group-option ${g === query ? 'active' : ''}" role="option" aria-selected="${g === query ? 'true' : 'false'}" data-group="${escapeHtml(g)}">
          <span class="stv-group-option-label">${escapeHtml(g)}</span>
          <button type="button" class="stv-group-del-btn" data-del-group="${escapeHtml(g)}" aria-label="删除历史分组 ${escapeHtml(g)}" title="删除该历史分组">×</button>
        </div>
      `).join('');
    };

    const openGroupDropdown = ({ filter = false } = {}) => {
      isFiltering = filter;
      isDropdownOpen = true;
      renderGroupDropdown();
      groupDropdown.classList.add('open');
      groupCombobox.classList.add('open');
      groupInput.setAttribute('aria-expanded', 'true');
    };

    const closeGroupDropdown = () => {
      isDropdownOpen = false;
      groupDropdown.classList.remove('open');
      groupCombobox.classList.remove('open');
      groupInput.setAttribute('aria-expanded', 'false');
    };

    groupInput.addEventListener('focus', () => openGroupDropdown({ filter: false }));
    groupInput.addEventListener('click', () => {
      if (!isDropdownOpen) openGroupDropdown({ filter: false });
    });
    groupInput.addEventListener('input', () => openGroupDropdown({ filter: true }));
    groupInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isDropdownOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeGroupDropdown();
      }
    });

    groupToggleBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isDropdownOpen) {
        closeGroupDropdown();
      } else {
        openGroupDropdown({ filter: false });
        groupInput.focus();
      }
    });

    groupDropdown.addEventListener('click', (e) => {
      const delBtn = e.target.closest('.stv-group-del-btn');
      if (delBtn) {
        e.preventDefault();
        e.stopPropagation();
        const targetGroup = delBtn.dataset.delGroup;
        removeRecentGroup(charInput.value, targetGroup);
        renderGroupDropdown();
        return;
      }

      const opt = e.target.closest('.stv-group-option');
      if (opt) {
        e.preventDefault();
        e.stopPropagation();
        groupInput.value = opt.dataset.group || '';
        closeGroupDropdown();
      }
    });

    charInput.addEventListener('input', () => {
      if (isDropdownOpen) renderGroupDropdown();
    });

    modalEl.addEventListener('pointerdown', (e) => {
      if (isDropdownOpen && !groupCombobox.contains(e.target)) {
        closeGroupDropdown();
      }
    });

    const buildFloorRowHtml = (idx) => {
      const m = chat[idx];
      const checked = selectedSet.has(idx);
      const speaker = m.name || (m.is_user ? userName : charName);
      const roleTag = m.is_user ? '用户' : 'AI';
      const currentTag = idx === currentFloorIdx
        ? `<span class="stv-current-floor-tag">当前位置</span>`
        : '';
      return `
        <label class="stv-floor-item ${checked ? 'checked' : ''}" data-floor-idx="${idx}">
          <input type="checkbox" class="stv-floor-chk" data-idx="${idx}" ${checked ? 'checked' : ''} />
          <div class="stv-floor-meta">
            <div class="stv-floor-top">
              <span class="stv-floor-num">#${idx + 1}</span>
              <span>${escapeHtml(speaker)}</span>
              <span class="stv-role-tag">${roleTag}</span>
              ${currentTag}
            </div>
            <div class="stv-floor-snippet">${escapeHtml(makeFloorSnippet(m.mes))}</div>
          </div>
        </label>
      `;
    };

    const updateSelectionCount = () => {
      countEl.textContent = `已选 ${selectedSet.size} / 共 ${total} 楼`;
    };

    const renderFloorWindow = ({ preserveScroll = false, scrollToBottom = false } = {}) => {
      const prevScrollHeight = floorListEl.scrollHeight;
      const prevScrollTop = floorListEl.scrollTop;

      const parts = [];
      if (visibleStartIdx > 0) {
        const nextBatch = Math.min(FLOOR_PAGE_SIZE, visibleStartIdx);
        parts.push(`
          <div class="stv-load-more-bar">
            <span>上方还有 <strong>${visibleStartIdx}</strong> 层更早对话未展开</span>
            <div class="stv-quick-pills">
              <button type="button" class="stv-pill-btn" id="stv-load-earlier">加载更早 ${nextBatch} 楼</button>
              <button type="button" class="stv-pill-btn" id="stv-load-all">展开全部 ${total} 楼</button>
            </div>
          </div>
        `);
      }

      for (let i = visibleStartIdx; i < total; i++) {
        parts.push(buildFloorRowHtml(i));
      }

      floorListEl.innerHTML = parts.join('');
      rangeHintEl.textContent = `当前显示 #${visibleStartIdx + 1} - #${total}`;
      updateSelectionCount();

      if (scrollToBottom) {
        floorListEl.scrollTop = floorListEl.scrollHeight;
      } else if (preserveScroll) {
        const delta = floorListEl.scrollHeight - prevScrollHeight;
        floorListEl.scrollTop = Math.max(0, prevScrollTop + delta);
      }

      const loadEarlierBtn = floorListEl.querySelector('#stv-load-earlier');
      if (loadEarlierBtn) {
        loadEarlierBtn.addEventListener('click', () => {
          visibleStartIdx = Math.max(0, visibleStartIdx - FLOOR_PAGE_SIZE);
          renderFloorWindow({ preserveScroll: true });
        });
      }
      const loadAllBtn = floorListEl.querySelector('#stv-load-all');
      if (loadAllBtn) {
        loadAllBtn.addEventListener('click', () => {
          visibleStartIdx = 0;
          renderFloorWindow({ preserveScroll: true });
        });
      }
    };

    const syncVisibleRowCheckboxes = () => {
      updateSelectionCount();
      floorListEl.querySelectorAll('.stv-floor-item').forEach(row => {
        const idx = Number(row.dataset.floorIdx);
        const isChecked = selectedSet.has(idx);
        row.classList.toggle('checked', isChecked);
        const chk = row.querySelector('.stv-floor-chk');
        if (chk) chk.checked = isChecked;
      });
    };

    // Event delegation for floor checkboxes (handles dynamic pagination effortlessly)
    floorListEl.addEventListener('change', (e) => {
      const chk = e.target.closest('.stv-floor-chk');
      if (!chk) return;
      const idx = Number(chk.dataset.idx);
      if (chk.checked) selectedSet.add(idx);
      else selectedSet.delete(idx);
      const row = chk.closest('.stv-floor-item');
      if (row) row.classList.toggle('checked', chk.checked);
      updateSelectionCount();
    });

    // Initial render centered on the currently viewed floor
    renderFloorWindow();
    const initialCurrentRow = floorListEl.querySelector(`.stv-floor-item[data-floor-idx="${currentFloorIdx}"]`);
    if (initialCurrentRow && typeof initialCurrentRow.scrollIntoView === 'function') {
      try {
        initialCurrentRow.scrollIntoView({ block: 'center' });
      } catch (_) {}
    }

    // Jump to specific 1-based floor number
    const jumpInput = backdrop.querySelector('#stv-jump-input');
    const performFloorJump = () => {
      const raw = parseInt(jumpInput.value, 10);
      if (Number.isNaN(raw)) return;
      const clamped = Math.min(Math.max(1, raw), total);
      jumpInput.value = String(clamped);
      const targetIdx = clamped - 1;

      if (targetIdx < visibleStartIdx) {
        visibleStartIdx = Math.max(0, targetIdx - 10);
        renderFloorWindow();
      }

      const row = floorListEl.querySelector(`.stv-floor-item[data-floor-idx="${targetIdx}"]`);
      if (row) {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.classList.remove('jump-flash');
        void row.offsetWidth;
        row.classList.add('jump-flash');
        setTimeout(() => row.classList.remove('jump-flash'), 1200);
      }
    };

    backdrop.querySelector('#stv-jump-btn').addEventListener('click', performFloorJump);
    jumpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        performFloorJump();
      }
    });

    // 3-state theme switcher in modal header
    backdrop.querySelectorAll('.stv-theme-opt').forEach(btn => {
      btn.addEventListener('click', () => {
        setPanelTheme(btn.dataset.themeMode);
      });
    });

    backdrop.querySelector('#stv-q-latest').addEventListener('click', () => {
      selectedSet.clear();
      selectedSet.add(total - 1);
      syncVisibleRowCheckboxes();
      floorListEl.scrollTop = floorListEl.scrollHeight;
    });

    backdrop.querySelector('#stv-q-last5').addEventListener('click', () => {
      selectedSet.clear();
      for (let i = Math.max(0, total - 5); i < total; i++) selectedSet.add(i);
      syncVisibleRowCheckboxes();
      floorListEl.scrollTop = floorListEl.scrollHeight;
    });

    backdrop.querySelector('#stv-q-all').addEventListener('click', () => {
      selectedSet.clear();
      for (let i = 0; i < total; i++) selectedSet.add(i);
      syncVisibleRowCheckboxes();
    });

    backdrop.querySelector('#stv-q-none').addEventListener('click', () => {
      selectedSet.clear();
      syncVisibleRowCheckboxes();
    });

    const rxToggle = backdrop.querySelector('#stv-m-inc-rx');
    const rxListEl = backdrop.querySelector('#stv-m-rx-list');
    rxToggle.addEventListener('change', () => {
      saveSettings({ includeRegexSnapshot: rxToggle.checked });
      rxListEl.style.display = rxToggle.checked ? 'flex' : 'none';
      const drawerChk = document.getElementById('stv_inc_regex');
      if (drawerChk) drawerChk.checked = rxToggle.checked;
    });

    rxListEl.querySelectorAll('.stv-rx-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.rxIdx);
        if (chk.checked) {
          selectedRegexIdx.add(idx);
          if (!rxToggle.checked) {
            rxToggle.checked = true;
            saveSettings({ includeRegexSnapshot: true });
            rxListEl.style.display = 'flex';
            const drawerChk = document.getElementById('stv_inc_regex');
            if (drawerChk) drawerChk.checked = true;
          }
        } else {
          selectedRegexIdx.delete(idx);
        }
      });
    });

    const globalRxToggle = backdrop.querySelector('#stv-m-inc-global-rx');
    const globalRxListEl = backdrop.querySelector('#stv-m-global-rx-list');
    const globalFoldBtn = backdrop.querySelector('#stv-m-global-fold');
    const syncGlobalListDisplay = () => {
      globalRxListEl.style.display = isGlobalListExpanded ? 'flex' : 'none';
      if (globalFoldBtn) {
        globalFoldBtn.textContent = isGlobalListExpanded ? '收起' : '展开';
      }
    };
    if (globalFoldBtn) {
      globalFoldBtn.addEventListener('click', () => {
        isGlobalListExpanded = !isGlobalListExpanded;
        syncGlobalListDisplay();
      });
    }
    globalRxToggle.addEventListener('change', () => {
      saveSettings({ includeGlobalRegex: globalRxToggle.checked });
      if (!globalRxToggle.checked) {
        isGlobalListExpanded = false;
      } else {
        isGlobalListExpanded = true;
      }
      syncGlobalListDisplay();
      const drawerChk = document.getElementById('stv_inc_global_regex');
      if (drawerChk) drawerChk.checked = globalRxToggle.checked;
    });

    globalRxListEl.querySelectorAll('.stv-global-rx-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.globalRxIdx);
        if (chk.checked) {
          selectedGlobalRegexIdx.add(idx);
          if (!globalRxToggle.checked) {
            globalRxToggle.checked = true;
            saveSettings({ includeGlobalRegex: true });
            const drawerChk = document.getElementById('stv_inc_global_regex');
            if (drawerChk) drawerChk.checked = true;
          }
        } else {
          selectedGlobalRegexIdx.delete(idx);
        }
      });
    });

    const presetRxToggle = backdrop.querySelector('#stv-m-inc-preset-rx');
    const presetRxListEl = backdrop.querySelector('#stv-m-preset-rx-list');
    const presetFoldBtn = backdrop.querySelector('#stv-m-preset-fold');
    const syncPresetListDisplay = () => {
      presetRxListEl.style.display = isPresetListExpanded ? 'flex' : 'none';
      if (presetFoldBtn) {
        presetFoldBtn.textContent = isPresetListExpanded ? '收起' : '展开挑选';
      }
    };
    if (presetFoldBtn) {
      presetFoldBtn.addEventListener('click', () => {
        isPresetListExpanded = !isPresetListExpanded;
        syncPresetListDisplay();
      });
    }
    presetRxToggle.addEventListener('change', () => {
      saveSettings({ includePresetRegex: presetRxToggle.checked });
      const drawerChk = document.getElementById('stv_inc_preset_regex');
      if (drawerChk) drawerChk.checked = presetRxToggle.checked;
    });

    presetRxListEl.querySelectorAll('.stv-preset-rx-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.presetRxIdx);
        if (chk.checked) {
          selectedPresetRegexIdx.add(idx);
          if (!presetRxToggle.checked) {
            presetRxToggle.checked = true;
            saveSettings({ includePresetRegex: true });
            const drawerChk = document.getElementById('stv_inc_preset_regex');
            if (drawerChk) drawerChk.checked = true;
          }
        } else {
          selectedPresetRegexIdx.delete(idx);
        }
      });
    });

    const collectModalParams = () => ({
      customTitle: backdrop.querySelector('#stv-m-title').value,
      fallbackTitle: defaultTitle,
      targetCharName: charInput.value,
      targetGroup: groupInput.value,
      selectedFloorIndices: Array.from(selectedSet),
      selectedRegexList: rxToggle.checked
        ? capturedRegex.filter((_, i) => selectedRegexIdx.has(i))
        : [],
      selectedGlobalRegexList: globalRxToggle.checked
        ? globalRegexScripts.filter((_, i) => selectedGlobalRegexIdx.has(i))
        : [],
      selectedPresetRegexList: presetRxToggle.checked
        ? presetRegexScripts.filter((_, i) => selectedPresetRegexIdx.has(i))
        : [],
      activePresetName: presetRegexInfo.hasPresetName ? presetRegexInfo.presetName : '',
    });

    backdrop.querySelector('#stv-m-close').addEventListener('click', closeArchiveModal);
    backdrop.querySelector('#stv-m-cancel').addEventListener('click', closeArchiveModal);

    backdrop.querySelector('#stv-m-push').addEventListener('click', () => {
      executeSaveAction({ modalParams: collectModalParams(), forceFileDownload: false });
    });

    backdrop.querySelector('#stv-m-download').addEventListener('click', () => {
      executeSaveAction({ modalParams: collectModalParams(), forceFileDownload: true });
    });
  }

  /* -------------------- Frosted Edge-Docking Floating Bookmark Button -------------------- */
  function syncFloatingBallVisibility() {
    const ball = document.getElementById('stv-float-ball');
    if (!ball) return;
    const cfg = getSettings();
    ball.classList.toggle('hidden', !cfg.showFloatingBall);
  }

  function mountFloatingBall() {
    if (document.getElementById('stv-float-ball')) {
      syncFloatingBallVisibility();
      syncAllThemes();
      return;
    }

    const cfg = getSettings();
    const ball = document.createElement('button');
    ball.type = 'button';
    ball.id = 'stv-float-ball';
    ball.setAttribute('aria-label', '打开酒馆归档箱选楼保存面板');
    ball.title = '酒馆归档箱：点击选楼保存，可拖动贴边';
    ball.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M19 21l-7-4.6L5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
        <path d="M9.5 9.5h5"></path>
      </svg>
    `;
    applyThemeToElement(ball);

    let idleTimer = null;
    const wakeBall = () => {
      if (idleTimer) clearTimeout(idleTimer);
      ball.classList.remove('idle');
    };
    const scheduleIdle = (delay = 2400) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!ball.classList.contains('dragging')) {
          ball.classList.add('idle');
        }
      }, delay);
    };

    const applyDockedPosition = (edge, topPx) => {
      const clampedTop = Math.min(Math.max(12, topPx), Math.max(12, window.innerHeight - BALL_SIZE - 12));
      const snapLeft = edge === 'left' ? EDGE_MARGIN : Math.max(EDGE_MARGIN, window.innerWidth - BALL_SIZE - EDGE_MARGIN);
      ball.style.left = `${snapLeft}px`;
      ball.style.top = `${clampedTop}px`;
      ball.style.right = 'auto';
      ball.style.bottom = 'auto';
      ball.classList.toggle('docked-left', edge === 'left');
      ball.classList.toggle('docked-right', edge !== 'left');
      return { edge: edge === 'left' ? 'left' : 'right', top: Math.round(clampedTop) };
    };

    // Restore saved position (supports both new { edge, top } and legacy { left, top })
    const saved = cfg.floatPos;
    let currentEdge = 'right';
    let currentTop = Math.max(60, window.innerHeight - 130);
    if (saved && typeof saved.top === 'number') {
      currentTop = saved.top;
      if (saved.edge === 'left' || saved.edge === 'right') {
        currentEdge = saved.edge;
      } else if (typeof saved.left === 'number') {
        currentEdge = saved.left + BALL_SIZE / 2 < window.innerWidth / 2 ? 'left' : 'right';
      }
    }
    applyDockedPosition(currentEdge, currentTop);

    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;
    let moved = false;

    ball.addEventListener('pointerenter', wakeBall);
    ball.addEventListener('pointerleave', () => scheduleIdle(1600));

    ball.addEventListener('pointerdown', (e) => {
      wakeBall();
      pointerId = e.pointerId;
      ball.setPointerCapture(pointerId);
      const rect = ball.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      moved = false;
      ball.classList.add('dragging');
      ball.classList.remove('docked-left', 'docked-right');
    });

    ball.addEventListener('pointermove', (e) => {
      if (pointerId !== e.pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
        moved = true;
      }
      if (!moved) return;
      const nextLeft = Math.min(Math.max(EDGE_MARGIN, origLeft + dx), window.innerWidth - BALL_SIZE - EDGE_MARGIN);
      const nextTop = Math.min(Math.max(12, origTop + dy), window.innerHeight - BALL_SIZE - 12);
      ball.style.left = `${nextLeft}px`;
      ball.style.top = `${nextTop}px`;
      ball.style.right = 'auto';
      ball.style.bottom = 'auto';
    });

    const endDrag = (e) => {
      if (pointerId !== e.pointerId) return;
      try { ball.releasePointerCapture(pointerId); } catch (_) {}
      pointerId = null;
      ball.classList.remove('dragging');

      const rect = ball.getBoundingClientRect();
      const targetEdge = rect.left + rect.width / 2 < window.innerWidth / 2 ? 'left' : 'right';
      const snapped = applyDockedPosition(targetEdge, rect.top);
      currentEdge = snapped.edge;
      currentTop = snapped.top;

      if (moved) {
        saveSettings({ floatPos: snapped });
      } else {
        openArchiveModal();
      }
      scheduleIdle(2200);
    };

    ball.addEventListener('pointerup', endDrag);
    ball.addEventListener('pointercancel', endDrag);

    window.addEventListener('resize', () => {
      applyDockedPosition(currentEdge, currentTop);
    });

    document.body.appendChild(ball);
    syncFloatingBallVisibility();
    scheduleIdle(2400);
  }

  /* -------------------- Extension Settings Drawer & Wand Menu -------------------- */
  function mountExtensionUi() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (container && !document.getElementById('st_vault_exporter_panel')) {
      const cfg = getSettings();
      const activeTheme = ['light', 'dark', 'auto'].includes(cfg.panelTheme) ? cfg.panelTheme : 'auto';
      const wrapper = document.createElement('div');
      wrapper.id = 'st_vault_exporter_panel';
      wrapper.className = 'inline-drawer';
      wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>酒馆归档箱联动 (ST Vault v2)</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div class="st-vault-ext-box">
            <label class="checkbox_label">
              <input id="stv_show_float" type="checkbox" ${cfg.showFloatingBall ? 'checked' : ''} />
              <span>显示贴边磨砂归档悬浮按钮（静置半透明，点击快捷选楼）</span>
            </label>

            <label class="st-vault-status-line" for="stv_panel_theme">弹窗与悬浮按钮外观主题：</label>
            <div class="st-vault-ext-row">
              <select id="stv_panel_theme" class="text_pole">
                <option value="auto" ${activeTheme === 'auto' ? 'selected' : ''}>跟随酒馆当前主题</option>
                <option value="light" ${activeTheme === 'light' ? 'selected' : ''}>日间纸质风</option>
                <option value="dark" ${activeTheme === 'dark' ? 'selected' : ''}>夜间低眩光风</option>
              </select>
            </div>

            <label class="st-vault-status-line">本机 App 接收地址（情况 A）：</label>
            <div class="st-vault-ext-row">
              <input id="stv_endpoint" class="text_pole" type="text" value="${escapeHtml(cfg.endpoint)}" placeholder="http://127.0.0.1:9527" />
              <input id="stv_default_group" class="text_pole" type="text" value="${escapeHtml(cfg.defaultGroup || '')}" placeholder="默认目标分组（留空=默认分组）" />
            </div>

            <label class="checkbox_label">
              <input id="stv_inc_regex" type="checkbox" ${cfg.includeRegexSnapshot ? 'checked' : ''} />
              <span>默认随附当前角色卡局部正则（自动归入角色分组）</span>
            </label>
            <label class="checkbox_label">
              <input id="stv_inc_global_regex" type="checkbox" ${cfg.includeGlobalRegex !== false ? 'checked' : ''} />
              <span>默认随附当前全局正则（可在导出面板逐条勾选）</span>
            </label>
            <label class="checkbox_label">
              <input id="stv_inc_preset_regex" type="checkbox" ${cfg.includePresetRegex ? 'checked' : ''} />
              <span>默认同步当前激活预设正则（可在导出面板展开挑选）</span>
            </label>
            <label class="checkbox_label">
              <input id="stv_inc_avatar" type="checkbox" ${cfg.includeAvatarThumb ? 'checked' : ''} />
              <span>打包角色头像缩略图（脱离酒馆不裂图）</span>
            </label>
            <label class="checkbox_label">
              <input id="stv_del_after" type="checkbox" ${cfg.deleteAfterPush ? 'checked' : ''} />
              <span>直传成功后询问是否移除已勾选楼层</span>
            </label>

            <div class="st-vault-btn-group">
              <div id="stv_btn_open_modal" class="menu_button interactable">打开可视化选楼保存面板</div>
            </div>
          </div>
        </div>
      `;
      container.appendChild(wrapper);

      wrapper.querySelector('#stv_show_float').addEventListener('change', (e) => {
        saveSettings({ showFloatingBall: e.target.checked });
        syncFloatingBallVisibility();
      });
      wrapper.querySelector('#stv_panel_theme').addEventListener('change', (e) => {
        setPanelTheme(e.target.value);
      });
      wrapper.querySelector('#stv_endpoint').addEventListener('change', e => saveSettings({ endpoint: e.target.value.trim() }));
      wrapper.querySelector('#stv_default_group').addEventListener('change', e => saveSettings({ defaultGroup: e.target.value.trim() }));
      wrapper.querySelector('#stv_inc_regex').addEventListener('change', e => saveSettings({ includeRegexSnapshot: e.target.checked }));
      wrapper.querySelector('#stv_inc_global_regex').addEventListener('change', e => saveSettings({ includeGlobalRegex: e.target.checked }));
      wrapper.querySelector('#stv_inc_preset_regex').addEventListener('change', e => saveSettings({ includePresetRegex: e.target.checked }));
      wrapper.querySelector('#stv_inc_avatar').addEventListener('change', e => saveSettings({ includeAvatarThumb: e.target.checked }));
      wrapper.querySelector('#stv_del_after').addEventListener('change', e => saveSettings({ deleteAfterPush: e.target.checked }));
      wrapper.querySelector('#stv_btn_open_modal').addEventListener('click', openArchiveModal);
    }

    // Wand menu shortcut opens the same visual floor-picker modal
    const wandMenu = document.getElementById('extensionsMenu');
    if (wandMenu && !document.getElementById('stv_wand_item')) {
      const item = document.createElement('div');
      item.id = 'stv_wand_item';
      item.className = 'list-group-item flex-container flexGap5 interactable';
      item.innerHTML = `<div class="fa-solid fa-box-archive extensionsMenuExtensionButton"></div><span>选楼送入归档箱</span>`;
      item.addEventListener('click', openArchiveModal);
      wandMenu.appendChild(item);
    }

    mountFloatingBall();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(mountExtensionUi, 800));
  } else {
    setTimeout(mountExtensionUi, 800);
  }
})();
