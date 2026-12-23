/* ==========================================================================
   ST Vault — Main Application Controller
   ========================================================================== */

import {
  applyRegexPipeline,
  isPromptOnlyRule,
  normalizeImportedRegexRules,
  renderFloorMarkup,
  mountShadowFloor,
  applyDialogueQuoteColoring,
  extractCleanFloorText,
  validateCotRegexInput,
} from './engine.js';
import {
  ensureCardSandboxBridge,
  setCardOfflineToastHandler,
} from './cardSandbox.js';
import { SANDBOX_SAMPLE_TEXT } from './presets.js';
import {
  DEFAULT_GROUP_NAME,
  DEFAULT_READER_STYLE,
  normalizeAppearancePreset,
  createDefaultCotRules,
  normalizeCotRules,
  resolveNativeFloorReasoning,
  loadVaultState,
  saveVaultState,
  saveReaderBgImage,
  saveBgImageAsset,
  loadBgImageAsset,
  listCustomFonts,
  saveCustomFont,
  loadCustomFontBuffer,
  deleteCustomFont,
  downloadTextFile,
  shareBlobViaSystemSheet,
  parseArchiveFromContent,
  mergeVaultStates,
  replaceVaultStates,
  ensureCharacter,
  updateCharacterNote,
  toggleCharacterPin,
  deleteCharacter,
  ensureCharacterGroup,
  createCharacterGroup,
  renameCharacterGroup,
  deleteCharacterGroup,
  moveArchive,
  mergeCharacterRegexRules,
  mergeGlobalRegexRules,
  syncActiveGlobalRegexRules,
  isDefaultPlaceholderGroupName,
  recordRegexGroupLocation,
  resolveActiveFloorVariables,
  deleteFloorSwipeAt,
  createRegexGroup,
  renameRegexGroup,
  deleteRegexGroup,
  toggleRegexGroupEnabled,
  isUngroupedRegexEnabled,
  toggleUngroupedRegexEnabled,
  isRuleGroupEnabled,
} from './storage.js';

let state = null;
let currentArchiveId = null;
let selectedCharacterId = null; // null = Character List; non-null = inside Character Groups view
const collapsedArchiveGroupIds = new Set();
let searchQuery = '';

let regexBindTab = 'global'; // 'global' | 'character'
let regexSelectedCharId = null;
let regexTabFilter = 'all';
const collapsedRegexGroupIds = new Set();
const collapsedQuickRegexGroupIds = new Set();

let renderedFloorLimit = 60;
let receiverOnline = false;
let vaultImportMode = 'merge'; // 'merge' | 'replace'

// Reader In-Page Search & Floor Jumper State
let inPageSearchOpen = false;
let inPageSearchQuery = '';
let inPageMatchMarks = [];
let inPageActiveIdx = -1;
let currentVisibleFloor = 1;
let currentFloorProgress = 0; // 0..100 inside current floor
let isDraggingFloorSlider = false;
let jumperExpanded = false;

const $ = (id) => document.getElementById(id);

function isOpsDrawerCollapsed() {
  if (typeof state?.settings?.opsCollapsed === 'boolean') {
    return state.settings.opsCollapsed;
  }
  // Auto-collapse on narrow mobile screens so reading area isn't crowded
  return window.innerWidth <= 840;
}

function syncOpsDrawerUi() {
  const collapsed = isOpsDrawerCollapsed();
  const drawer = $('reader-ops-drawer');
  const toggleBtn = $('btn-toggle-ops-drawer');
  if (drawer) drawer.classList.toggle('collapsed', collapsed);
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
    toggleBtn.textContent = collapsed ? '操作台 ▾' : '收起 ▴';
    toggleBtn.classList.toggle('btn-toggle', !collapsed);
    toggleBtn.classList.toggle('on', !collapsed);
  }
}

const FONT_FAMILY_MAP = {
  serif: '"Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", Georgia, serif',
  sans: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  system: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
};

const FONT_WEIGHT_LABELS = {
  300: '细体',
  400: '常规',
  500: '中等',
  600: '中粗',
  700: '粗体',
};

let customFontsMeta = [];
const loadedCustomFontFamilies = new Map(); // fontId -> css font-family name
let lastAppliedDialogueEnabled = null;

function formatFontWeightLabel(weight) {
  const w = Number(weight) || 400;
  return `${w} ${FONT_WEIGHT_LABELS[w] || '常规'}`;
}

function formatBytesLabel(bytes) {
  const b = Number(bytes) || 0;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${b} B`;
}

function getSafeCssFontFamilyName(fontId) {
  return `STVaultCustomFont_${String(fontId || '').replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

async function ensureCustomFontLoaded(fontId, bufferOverride = null) {
  if (!fontId) return null;
  if (loadedCustomFontFamilies.has(fontId)) {
    return loadedCustomFontFamilies.get(fontId);
  }
  const buffer = bufferOverride || (await loadCustomFontBuffer(fontId));
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) {
    return null;
  }
  const familyName = getSafeCssFontFamilyName(fontId);
  if (typeof FontFace !== 'function' || !document.fonts) {
    return null;
  }
  const face = new FontFace(familyName, buffer.slice(0));
  await face.load();
  document.fonts.add(face);
  loadedCustomFontFamilies.set(fontId, familyName);
  return familyName;
}

function resolveFontFamilyStack(fontFamily) {
  if (typeof fontFamily === 'string' && fontFamily.startsWith('custom:')) {
    const id = fontFamily.slice('custom:'.length);
    const loadedName = loadedCustomFontFamilies.get(id);
    if (loadedName) {
      return `"${loadedName}", ${FONT_FAMILY_MAP.serif}`;
    }
    return FONT_FAMILY_MAP.serif;
  }
  return FONT_FAMILY_MAP[fontFamily] || FONT_FAMILY_MAP.serif;
}

function syncAllFloorDialogueColors(enabled) {
  const stream = $('reader-stream');
  if (!stream) return;
  const hosts = stream.querySelectorAll('.floor-shadow-host');
  hosts.forEach(hostEl => {
    applyDialogueQuoteColoring(hostEl, Boolean(enabled));
  });
}

function getReaderStyle() {
  const raw = state?.settings?.readerStyle || {};
  const merged = Object.assign({}, DEFAULT_READER_STYLE, raw);
  if (typeof raw.fontSize !== 'number' && typeof state?.settings?.readerFontSize === 'number') {
    merged.fontSize = state.settings.readerFontSize;
  }
  return merged;
}

function syncIndependentBgLayer(layerEl, { bgImage, bgBrightness, bgBlur }) {
  if (!layerEl) return;
  const hasImg = Boolean(bgImage);
  if (hasImg) {
    layerEl.style.backgroundImage = `url("${bgImage}")`;
    layerEl.style.filter = `brightness(${(bgBrightness / 100).toFixed(3)}) blur(${bgBlur}px)`;
    layerEl.style.transform = bgBlur > 0
      ? `translateZ(0) scale(${(1 + bgBlur * 0.0045).toFixed(4)})`
      : 'translateZ(0)';
  } else {
    layerEl.style.backgroundImage = '';
    layerEl.style.filter = bgBrightness !== 100 ? `brightness(${(bgBrightness / 100).toFixed(3)})` : 'none';
    layerEl.style.transform = 'translateZ(0)';
  }
}

function normalizeHexColor(raw) {
  const s = String(raw || '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return `#${s.toLowerCase()}`;
  }
  return null;
}

function isLightHexColor(hex) {
  const norm = normalizeHexColor(hex);
  if (!norm) return false;
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum >= 0.58;
}

function syncNativeSystemBarAppearance(overrideStyle = null, overrideBgImage = undefined) {
  const isLightTheme = state?.settings?.theme === 'light';
  let isLightBg = isLightTheme;

  const isImmersive = document.body.classList.contains('immersive-reading');
  if (isImmersive) {
    const rs = overrideStyle ? Object.assign({}, DEFAULT_READER_STYLE, overrideStyle) : getReaderStyle();
    const bgImage = overrideBgImage !== undefined ? (overrideBgImage || '') : (state?.readerBgImage || '');
    if (bgImage) {
      const bright = Number.isFinite(Number(rs.bgBrightness)) ? Number(rs.bgBrightness) : 100;
      isLightBg = bright >= 115 || (isLightTheme && bright >= 85);
    } else if (rs.bgColor) {
      isLightBg = isLightHexColor(rs.bgColor);
    } else {
      isLightBg = isLightTheme;
    }
  }

  if (window.AndroidBridge) {
    document.body.classList.add('is-native-android');
    if (typeof window.AndroidBridge.setSystemBarAppearance === 'function') {
      window.AndroidBridge.setSystemBarAppearance(Boolean(isLightBg));
    } else if (typeof window.AndroidBridge.syncSystemBarTheme === 'function') {
      window.AndroidBridge.syncSystemBarTheme(Boolean(isLightBg));
    }
  }
}

function applyReaderAppearance(overrideStyle = null, overrideBgImage = undefined) {
  const rs = overrideStyle ? Object.assign({}, DEFAULT_READER_STYLE, overrideStyle) : getReaderStyle();
  const bgImage = overrideBgImage !== undefined ? (overrideBgImage || '') : (state?.readerBgImage || '');
  rs.hasBgImage = Boolean(bgImage);

  if (state?.settings) {
    state.settings.readerStyle = rs;
    state.settings.readerFontSize = rs.fontSize;
  }

  const root = document.documentElement.style;
  const rawPad = Number(rs.pagePaddingX);
  const fontSize = Math.min(26, Math.max(12, Number(rs.fontSize) || 16));
  const rawWeight = Number(rs.fontWeight);
  const fontWeight = Math.min(700, Math.max(300, Math.round((Number.isFinite(rawWeight) ? rawWeight : 400) / 100) * 100));
  const lineHeight = Math.min(2.4, Math.max(1.4, Number(rs.lineHeight) || 1.85));
  const paraSpacing = Math.min(2.0, Math.max(0.3, Number(rs.paraSpacing) || 0.95));
  const pagePaddingX = Math.min(48, Math.max(4, Number.isFinite(rawPad) ? rawPad : 16));
  const bgBrightness = Math.min(150, Math.max(20, Number.isFinite(Number(rs.bgBrightness)) ? Number(rs.bgBrightness) : 100));
  const bgBlur = Math.min(20, Math.max(0, Number.isFinite(Number(rs.bgBlur)) ? Number(rs.bgBlur) : 0));
  const fontStack = resolveFontFamilyStack(rs.fontFamily);
  const dialogueOn = Boolean(rs.dialogueColorEnabled);
  const isLightTheme = state?.settings?.theme === 'light';
  const defaultDialogueColor = isLightTheme ? '#9c3d38' : '#e09a8a';

  rs.fontSize = fontSize;
  rs.fontWeight = fontWeight;
  rs.lineHeight = lineHeight;
  rs.paraSpacing = paraSpacing;
  rs.pagePaddingX = pagePaddingX;
  rs.bgBrightness = bgBrightness;
  rs.bgBlur = bgBlur;
  rs.dialogueColorEnabled = dialogueOn;

  root.setProperty('--reader-font-family', fontStack);
  root.setProperty('--reader-font-size', `${fontSize}px`);
  root.setProperty('--reader-font-weight', String(fontWeight));
  root.setProperty('--reader-line-height', String(lineHeight));
  root.setProperty('--reader-para-gap', `${paraSpacing}em`);
  root.setProperty('--reader-page-px', `${pagePaddingX}px`);

  if (rs.bgColor) root.setProperty('--reader-bg-custom', rs.bgColor);
  else root.removeProperty('--reader-bg-custom');

  if (rs.textColor) root.setProperty('--reader-text-custom', rs.textColor);
  else root.removeProperty('--reader-text-custom');

  if (rs.quoteColor) root.setProperty('--reader-quote-custom', rs.quoteColor);
  else root.removeProperty('--reader-quote-custom');

  if (dialogueOn) {
    root.setProperty('--reader-dialogue-color', rs.dialogueColor || rs.quoteColor || defaultDialogueColor);
  } else {
    root.removeProperty('--reader-dialogue-color');
  }

  document.body.classList.toggle('reader-paper-texture', Boolean(rs.paperTexture));
  document.body.classList.toggle('reader-has-bg-image', rs.hasBgImage);
  document.body.classList.toggle('reader-dialogue-color-on', dialogueOn);

  if (lastAppliedDialogueEnabled !== dialogueOn) {
    lastAppliedDialogueEnabled = dialogueOn;
    syncAllFloorDialogueColors(dialogueOn);
  }

  // Apply brightness & blur ONLY to independent background layers (never foreground text!)
  syncIndependentBgLayer($('reader-bg-layer'), { bgImage, bgBrightness, bgBlur });
  syncIndependentBgLayer($('ap-preview-bg'), { bgImage, bgBrightness, bgBlur });
  syncNativeSystemBarAppearance(rs, bgImage);

  const readout = $('reader-font-readout');
  if (readout) readout.textContent = `${fontSize}px`;
}

function applyReaderFontSize(px) {
  const clamped = Math.min(26, Math.max(12, Number(px) || 16));
  const rs = getReaderStyle();
  rs.fontSize = clamped;
  applyReaderAppearance(rs);
}

async function readAndOptimizeBgImage(file) {
  if (!file || !file.type || !file.type.startsWith('image/')) {
    throw new Error('请选择有效的图片文件');
  }
  const rawDataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

  // Preserve animated GIFs directly when within reasonable size
  if (file.type === 'image/gif' && file.size <= 4.5 * 1024 * 1024) {
    return rawDataUrl;
  }

  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('解码图片失败'));
      el.src = rawDataUrl;
    });

    const maxEdge = 2160;
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (!w || !h || (Math.max(w, h) <= maxEdge && file.size <= 900 * 1024)) {
      return rawDataUrl;
    }

    const ratio = Math.min(1, maxEdge / Math.max(w, h));
    const targetW = Math.max(1, Math.round(w * ratio));
    const targetH = Math.max(1, Math.round(h * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx2d = canvas.getContext('2d');
    ctx2d.drawImage(img, 0, 0, targetW, targetH);

    let out = canvas.toDataURL('image/webp', 0.85);
    if (!out.startsWith('data:image/webp')) {
      out = canvas.toDataURL('image/jpeg', 0.85);
    }
    return out;
  } catch (_) {
    return rawDataUrl;
  }
}

function getAppearancePresets() {
  if (!state?.settings) return [];
  if (!Array.isArray(state.settings.appearancePresets)) {
    state.settings.appearancePresets = [];
  }
  return state.settings.appearancePresets;
}

function getBgModeFromStyle(style, hasImg = false) {
  if (hasImg || style?.bgImageId) return 'image';
  return style?.paperTexture === false ? 'solid' : 'paper';
}

function buildAppearancePresetSnapshot({ id, name, baseTheme, style, bgImageId = '', createdAt = Date.now() }) {
  const rs = { ...DEFAULT_READER_STYLE, ...(style || {}) };
  const resolvedBgId = String(bgImageId || rs.bgImageId || '').trim();
  const bgMode = resolvedBgId ? 'image' : (rs.paperTexture === false ? 'solid' : 'paper');
  return normalizeAppearancePreset({
    id,
    name,
    baseTheme: baseTheme === 'dark' ? 'dark' : 'light',
    bgMode,
    bgColor: rs.bgColor || '',
    bgImageId: resolvedBgId,
    paperTexture: bgMode === 'paper',
    bgBrightness: rs.bgBrightness,
    bgBlur: rs.bgBlur,
    fontFamily: rs.fontFamily || 'serif',
    textColor: rs.textColor || '',
    quoteColor: rs.quoteColor || '',
    dialogueColorEnabled: Boolean(rs.dialogueColorEnabled),
    dialogueColor: rs.dialogueColor || '',
    fontSize: rs.fontSize,
    lineHeight: rs.lineHeight,
    paraSpacing: rs.paraSpacing,
    pagePaddingX: rs.pagePaddingX,
    fontWeight: rs.fontWeight,
    createdAt,
    updatedAt: Date.now(),
  });
}

function openStackedPromptDialog({ title = '输入名称', message = '', defaultValue = '', placeholder = '', confirmLabel = '确定', cancelLabel = '取消', onConfirm }) {
  const existing = document.getElementById('stacked-prompt-backdrop');
  if (existing) existing.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'stacked-prompt-backdrop';
  backdrop.className = 'stacked-confirm-backdrop';
  backdrop.innerHTML = `
    <div class="stacked-confirm-dialog" role="dialog" aria-modal="true">
      <div class="stacked-confirm-header">${escapeHtml(title)}</div>
      <div class="stacked-confirm-body">
        ${message ? `<div style="font-size:12.5px; color:var(--text-secondary);">${escapeHtml(message)}</div>` : ''}
        <input type="text" class="stacked-prompt-input" id="stacked-prompt-input" maxlength="48" value="${escapeHtml(defaultValue)}" placeholder="${escapeHtml(placeholder)}" />
      </div>
      <div class="stacked-confirm-footer">
        <button type="button" class="btn" data-sp-act="cancel">${escapeHtml(cancelLabel)}</button>
        <button type="button" class="btn btn-primary" data-sp-act="confirm">${escapeHtml(confirmLabel)}</button>
      </div>
    </div>
  `;

  const inputEl = backdrop.querySelector('#stacked-prompt-input');
  const close = () => backdrop.remove();
  const submit = async () => {
    const val = String(inputEl.value || '').trim();
    if (!val) {
      inputEl.focus();
      showToast('请输入名称');
      return;
    }
    close();
    if (typeof onConfirm === 'function') await onConfirm(val);
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector('[data-sp-act="cancel"]').addEventListener('click', close);
  backdrop.querySelector('[data-sp-act="confirm"]').addEventListener('click', submit);
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      close();
    }
  });
  document.body.appendChild(backdrop);
  setTimeout(() => {
    inputEl.focus();
    inputEl.select();
  }, 20);
}

/**
 * Safely resolve and apply a saved appearance preset by ID.
 * If referenced bgImageId or custom font was deleted, smoothly falls back without throwing.
 */
async function applyAppearancePresetById(presetId, { overrideBaseTheme = null, showSuccessToast = true, persist = true } = {}) {
  const presets = getAppearancePresets();
  const preset = presets.find(p => p.id === presetId);
  if (!preset) return null;

  let resolvedBgImage = '';
  let resolvedBgImageId = '';
  if (preset.bgMode === 'image' && preset.bgImageId) {
    try {
      const loaded = await loadBgImageAsset(preset.bgImageId);
      if (loaded) {
        resolvedBgImage = loaded;
        resolvedBgImageId = preset.bgImageId;
      }
    } catch (_) {
      resolvedBgImage = '';
      resolvedBgImageId = '';
    }
  }

  let resolvedFontFamily = preset.fontFamily || 'serif';
  if (resolvedFontFamily.startsWith('custom:')) {
    const fontId = resolvedFontFamily.slice('custom:'.length);
    try {
      const loadedFace = await ensureCustomFontLoaded(fontId);
      if (!loadedFace) resolvedFontFamily = 'serif';
    } catch (_) {
      resolvedFontFamily = 'serif';
    }
  }

  const nextStyle = {
    ...DEFAULT_READER_STYLE,
    bgColor: preset.bgColor || '',
    paperTexture: resolvedBgImage ? Boolean(preset.paperTexture) : (preset.bgMode !== 'solid'),
    hasBgImage: Boolean(resolvedBgImage),
    bgImageId: resolvedBgImageId,
    bgBrightness: preset.bgBrightness,
    bgBlur: preset.bgBlur,
    fontFamily: resolvedFontFamily,
    textColor: preset.textColor || '',
    quoteColor: preset.quoteColor || '',
    dialogueColorEnabled: Boolean(preset.dialogueColorEnabled),
    dialogueColor: preset.dialogueColor || '',
    fontSize: preset.fontSize,
    lineHeight: preset.lineHeight,
    paraSpacing: preset.paraSpacing,
    pagePaddingX: preset.pagePaddingX,
    fontWeight: preset.fontWeight,
  };

  const targetTheme = overrideBaseTheme || preset.baseTheme || state.settings.theme;
  state.settings.activeAppearancePresetId = preset.id;
  await saveReaderBgImage(state, resolvedBgImage);
  applyAppTheme(targetTheme, { skipPresetAutoSwitch: true });
  applyReaderAppearance(nextStyle, resolvedBgImage);
  if (persist) {
    await saveVaultState(state);
  }
  if (showSuccessToast) {
    showToast(`已切换搭配「${preset.name}」`);
  }
  return { preset, nextStyle, resolvedBgImage, targetTheme };
}

function openReaderAppearanceModal() {
  const initial = { ...getReaderStyle() };
  const initialBgImage = state?.readerBgImage || '';
  const initialBgImageId = initial.bgImageId || '';
  const initialTheme = state?.settings?.theme || 'light';
  const draft = { ...initial };
  let draftBgImage = initialBgImage;
  let draftBgImageId = initialBgImageId;
  let draftBgDirty = false;

  const isLight = state?.settings?.theme === 'light';
  const defBg = isLight ? '#f6f3ec' : '#1c222d';
  const defText = isLight ? '#26231f' : '#d6dce4';
  const defQuote = isLight ? '#9c3d38' : '#c97d76';

  openModal({
    title: '阅读外观可视化自定义',
    bodyHtml: `
      <div class="appearance-presets-box" style="margin-bottom:12px;">
        <div class="appearance-presets-header">
          <span class="appearance-presets-title">我的美化搭配方案</span>
          <div class="appearance-presets-actions">
            <button type="button" class="btn btn-sm" id="ap-btn-update-preset" ${state?.settings?.activeAppearancePresetId ? '' : 'disabled'}>更新当前搭配</button>
            <button type="button" class="btn btn-sm btn-primary" id="ap-btn-save-preset">存为新搭配</button>
          </div>
        </div>
        <div class="appearance-preset-cards" id="ap-preset-cards"></div>
      </div>

      <p style="margin:0 0 10px; font-size:12.5px; color:var(--text-secondary);">
        支持本地上传自定义背景图（持久化存入本地数据库，离线/重启不丢失）或调节纯色纸纹；背景亮度与模糊度仅作用于底层背景图层，前景正文始终保持清晰锐利。
      </p>
      <div class="appearance-grid">
        <div class="appearance-item full">
          <div class="appearance-label-row">
            <span>阅读背景 · 内置预设（含柔和纸质纹理）</span>
            <span class="appearance-val">一键切换底纹</span>
          </div>
          <div class="appearance-preset-row">
            <button type="button" class="appearance-preset-btn" data-bg-preset="paper">
              <span class="appearance-preset-swatch" style="background:#f4efe4;"></span>
              <span>纸质纹理（暖底）</span>
            </button>
            <button type="button" class="appearance-preset-btn" data-bg-preset="night">
              <span class="appearance-preset-swatch" style="background:#1c222d;"></span>
              <span>夜间护眼</span>
            </button>
            <button type="button" class="appearance-preset-btn" data-bg-preset="follow">
              <span class="appearance-preset-swatch" style="background:linear-gradient(135deg,#f6f3ec 50%,#1c222d 50%);"></span>
              <span>跟随主题</span>
            </button>
          </div>
        </div>

        <div class="appearance-item full">
          <div class="appearance-label-row">
            <span>阅读背景 · 上传自定义背景图片（离线持久化）</span>
            <span class="appearance-val" id="ap-bg-img-status">${draftBgImage ? '已启用自定义背景图' : '未设置（当前使用预设/纯色）'}</span>
          </div>
          <div class="appearance-bg-upload-row">
            <div class="appearance-bg-info">
              <div class="appearance-bg-thumb" id="ap-bg-thumb">${draftBgImage ? '' : '无图'}</div>
              <span style="font-size:12px; color:var(--text-secondary); line-height:1.45;">
                存入本地 IndexedDB，重启 App 不丢失。亮度和模糊度仅作用于底层背景图层，前景正文始终清晰。
              </span>
            </div>
            <div style="display:flex; gap:6px; flex-shrink:0;">
              <input type="file" id="ap-bg-file-input" accept="image/*" style="display:none;" />
              <button type="button" class="btn btn-sm btn-primary" id="ap-btn-upload-bg">选择背景图片</button>
              <button type="button" class="btn btn-sm" id="ap-btn-clear-bg" ${draftBgImage ? '' : 'disabled'}>清除背景图</button>
            </div>
          </div>
          <div class="appearance-bg-sliders">
            <div>
              <div class="appearance-label-row" style="margin-bottom:4px;">
                <span>背景亮度</span>
                <span class="appearance-val" id="ap-bg-bright-val">${draft.bgBrightness}%</span>
              </div>
              <input type="range" id="ap-bg-brightness" class="appearance-range" min="20" max="150" step="1" value="${draft.bgBrightness}" />
            </div>
            <div>
              <div class="appearance-label-row" style="margin-bottom:4px;">
                <span>背景模糊度</span>
                <span class="appearance-val" id="ap-bg-blur-val">${draft.bgBlur}px</span>
              </div>
              <input type="range" id="ap-bg-blur" class="appearance-range" min="0" max="20" step="0.5" value="${draft.bgBlur}" />
            </div>
          </div>
        </div>

        <div class="appearance-item">
          <div class="appearance-label-row">
            <span>阅读背景 · 自定义纯色</span>
            <button type="button" class="btn btn-sm" id="ap-bg-reset" style="padding:2px 6px; font-size:11px;">跟随主题</button>
          </div>
          <div class="appearance-color-row">
            <input type="color" id="ap-bg-color" class="appearance-color-input" value="${escapeHtml(draft.bgColor || defBg)}" />
            <input type="text" id="ap-bg-hex" class="appearance-hex-input" maxlength="7" value="${escapeHtml((draft.bgColor || defBg).toUpperCase())}" placeholder="#EAE2E2" aria-label="背景纯色 Hex 色号" />
            <span class="appearance-val" id="ap-bg-val">${draft.bgColor ? '自定义' : '跟随主题'}</span>
          </div>
          <label style="display:flex; align-items:center; gap:6px; font-size:12px; color:var(--text-secondary); cursor:pointer; margin-top:2px;">
            <input type="checkbox" id="ap-paper-tex" ${draft.paperTexture ? 'checked' : ''} />
            <span>开启细微纸质纹理底纹</span>
          </label>
        </div>

        <div class="appearance-item">
          <div class="appearance-label-row">
            <span>正文文字颜色</span>
            <button type="button" class="btn btn-sm" id="ap-text-reset" style="padding:2px 6px; font-size:11px;">跟随主题</button>
          </div>
          <div class="appearance-color-row">
            <input type="color" id="ap-text-color" class="appearance-color-input" value="${escapeHtml(draft.textColor || defText)}" />
            <input type="text" id="ap-text-hex" class="appearance-hex-input" maxlength="7" value="${escapeHtml((draft.textColor || defText).toUpperCase())}" placeholder="#26231F" aria-label="字体颜色 Hex 色号" />
            <span class="appearance-val" id="ap-text-val">${draft.textColor ? '自定义' : '跟随主题'}</span>
          </div>
        </div>

        <div class="appearance-item">
          <div class="appearance-label-row">
            <span>对话 / 引号独立色号</span>
            <button type="button" class="btn btn-sm" id="ap-dialogue-reset" style="padding:2px 6px; font-size:11px;">跟随默认</button>
          </div>
          <label style="display:flex; align-items:center; gap:7px; font-size:12px; color:var(--text-secondary); cursor:pointer; margin-bottom:4px;">
            <input type="checkbox" id="ap-dialogue-enabled" ${draft.dialogueColorEnabled ? 'checked' : ''} />
            <span>仅着色中文引号 “…”「…」『…』</span>
          </label>
          <div class="appearance-color-row">
            <input type="color" id="ap-dialogue-color" class="appearance-color-input" value="${escapeHtml(draft.dialogueColor || draft.quoteColor || defQuote)}" />
            <input type="text" id="ap-dialogue-hex" class="appearance-hex-input" maxlength="7" value="${escapeHtml((draft.dialogueColor || draft.quoteColor || defQuote).toUpperCase())}" placeholder="#9C3D38" aria-label="对话色号 Hex" />
            <span class="appearance-val" id="ap-dialogue-val">${draft.dialogueColorEnabled ? '已启用' : '已关闭'}</span>
          </div>
        </div>

        <div class="appearance-item full">
          <div class="appearance-label-row">
            <span>阅读字体（内置 + 本地导入，存 IndexedDB）</span>
            <div style="display:flex; gap:6px; align-items:center;">
              <input type="file" id="ap-font-file-input" accept=".ttf,.otf,.woff2,.woff,font/*,*/*" style="display:none;" />
              <button type="button" class="btn btn-sm btn-primary" id="ap-btn-import-font">导入字体</button>
            </div>
          </div>
          <div class="appearance-font-list" id="ap-font-list"></div>
        </div>

        <div class="appearance-item">
          <div class="appearance-label-row">
            <span>正文字号</span>
            <span class="appearance-val" id="ap-size-val">${draft.fontSize}px</span>
          </div>
          <input type="range" id="ap-font-size" class="appearance-range" min="12" max="24" step="1" value="${draft.fontSize}" />
        </div>

        <div class="appearance-item">
          <div class="appearance-label-row">
            <span>行距 (Line Height)</span>
            <span class="appearance-val" id="ap-lh-val">${Number(draft.lineHeight).toFixed(2)}</span>
          </div>
          <input type="range" id="ap-line-height" class="appearance-range" min="1.4" max="2.4" step="0.05" value="${draft.lineHeight}" />
        </div>

        <div class="appearance-item">
          <div class="appearance-label-row">
            <span>段间距</span>
            <span class="appearance-val" id="ap-para-val">${Number(draft.paraSpacing).toFixed(2)}em</span>
          </div>
          <input type="range" id="ap-para-spacing" class="appearance-range" min="0.3" max="2.0" step="0.05" value="${draft.paraSpacing}" />
        </div>

        <div class="appearance-item">
          <div class="appearance-label-row">
            <span>左右内边距</span>
            <span class="appearance-val" id="ap-pad-val">${draft.pagePaddingX}px</span>
          </div>
          <input type="range" id="ap-page-pad" class="appearance-range" min="4" max="48" step="2" value="${draft.pagePaddingX}" />
        </div>

        <div class="appearance-item full">
          <div class="appearance-label-row">
            <span>字重 (Font Weight)</span>
            <span class="appearance-val" id="ap-weight-val">${formatFontWeightLabel(draft.fontWeight)}</span>
          </div>
          <input type="range" id="ap-font-weight" class="appearance-range" min="300" max="700" step="100" value="${Number(draft.fontWeight) || 400}" />
        </div>
      </div>

      <div class="appearance-preview-card">
        <div class="appearance-preview-bg" id="ap-preview-bg" aria-hidden="true"></div>
        <div class="appearance-preview-content">
          <p>雨丝在旧书店的木格窗外轻轻滑落，台灯投下一圈克制而温润的光晕。</p>
          <p><span class="pv-quote">“坐下喝杯热茶吧，这些记录我替你妥善收好了。”</span>她将那本线装册子轻轻推过桌沿。</p>
        </div>
      </div>
    `,
    footerButtons: [
      {
        label: '恢复默认纸质风',
        onClick: async () => {
          state.settings.activeAppearancePresetId = '';
          await saveReaderBgImage(state, '');
          applyReaderAppearance({ ...DEFAULT_READER_STYLE }, '');
          await saveVaultState(state);
          renderArchiveList();
          closeModal();
          showToast('已恢复默认纸质书阅读外观');
        },
      },
      {
        label: '取消',
        onClick: () => {
          applyAppTheme(initialTheme, { skipPresetAutoSwitch: true });
          applyReaderAppearance(initial, initialBgImage);
          renderArchiveList();
          closeModal();
        },
      },
      {
        label: '保存外观设置',
        className: 'btn-primary',
        onClick: async () => {
          const committedBgId = await ensureDraftBgAssetId();
          draft.bgImageId = committedBgId;
          await saveReaderBgImage(state, draftBgImage);
          applyReaderAppearance(draft, draftBgImage);
          await saveVaultState(state);
          renderArchiveList();
          closeModal();
          showToast('已保存阅读外观与背景设置');
        },
      },
    ],
  });

  const ensureDraftBgAssetId = async () => {
    if (!draftBgImage) {
      draftBgImageId = '';
      draftBgDirty = false;
      draft.bgImageId = '';
      return '';
    }
    if (draftBgDirty || !draftBgImageId) {
      const savedId = await saveBgImageAsset(draftBgImage);
      if (savedId) {
        draftBgImageId = savedId;
        draft.bgImageId = savedId;
        draftBgDirty = false;
      }
      return savedId;
    }
    return draftBgImageId;
  };

  const syncBgThumbUi = () => {
    const thumb = $('ap-bg-thumb');
    const status = $('ap-bg-img-status');
    const clearBtn = $('ap-btn-clear-bg');
    if (thumb) {
      if (draftBgImage) {
        thumb.style.backgroundImage = `url("${draftBgImage}")`;
        thumb.textContent = '';
      } else {
        thumb.style.backgroundImage = '';
        thumb.textContent = '无图';
      }
    }
    if (status) {
      status.textContent = draftBgImage ? '已启用自定义背景图' : '未设置（当前使用预设/纯色）';
    }
    if (clearBtn) {
      clearBtn.disabled = !draftBgImage;
    }
  };

  const syncModalInputsFromDraft = () => {
    const curLight = state?.settings?.theme === 'light';
    const curDefBg = curLight ? '#f6f3ec' : '#1c222d';
    const curDefText = curLight ? '#26231f' : '#d6dce4';
    const curDefQuote = curLight ? '#9c3d38' : '#c97d76';

    $('ap-bg-brightness').value = String(draft.bgBrightness);
    $('ap-bg-bright-val').textContent = `${draft.bgBrightness}%`;
    $('ap-bg-blur').value = String(draft.bgBlur);
    $('ap-bg-blur-val').textContent = `${draft.bgBlur}px`;

    $('ap-bg-color').value = draft.bgColor || curDefBg;
    $('ap-bg-hex').value = (draft.bgColor || curDefBg).toUpperCase();
    $('ap-bg-hex').classList.remove('invalid');
    $('ap-bg-val').textContent = draft.bgColor ? '自定义' : '跟随主题';
    $('ap-paper-tex').checked = Boolean(draft.paperTexture);

    $('ap-text-color').value = draft.textColor || curDefText;
    $('ap-text-hex').value = (draft.textColor || curDefText).toUpperCase();
    $('ap-text-hex').classList.remove('invalid');
    $('ap-text-val').textContent = draft.textColor ? '自定义' : '跟随主题';

    $('ap-dialogue-enabled').checked = Boolean(draft.dialogueColorEnabled);
    $('ap-dialogue-color').value = draft.dialogueColor || draft.quoteColor || curDefQuote;
    $('ap-dialogue-hex').value = (draft.dialogueColor || draft.quoteColor || curDefQuote).toUpperCase();
    $('ap-dialogue-hex').classList.remove('invalid');
    $('ap-dialogue-val').textContent = draft.dialogueColorEnabled ? '已启用' : '已关闭';

    $('ap-font-size').value = String(draft.fontSize);
    $('ap-size-val').textContent = `${draft.fontSize}px`;
    $('ap-line-height').value = String(draft.lineHeight);
    $('ap-lh-val').textContent = Number(draft.lineHeight).toFixed(2);
    $('ap-para-spacing').value = String(draft.paraSpacing);
    $('ap-para-val').textContent = `${Number(draft.paraSpacing).toFixed(2)}em`;
    $('ap-page-pad').value = String(draft.pagePaddingX);
    $('ap-pad-val').textContent = `${draft.pagePaddingX}px`;
    $('ap-font-weight').value = String(Number(draft.fontWeight) || 400);
    $('ap-weight-val').textContent = formatFontWeightLabel(draft.fontWeight);
  };

  const renderPresetCards = () => {
    const container = $('ap-preset-cards');
    const updateBtn = $('ap-btn-update-preset');
    if (!container) return;

    const presets = getAppearancePresets();
    const activeId = state?.settings?.activeAppearancePresetId || '';
    const dayDefId = state?.settings?.defaultLightPresetId || '';
    const nightDefId = state?.settings?.defaultDarkPresetId || '';

    if (updateBtn) {
      updateBtn.disabled = !activeId || !presets.some(p => p.id === activeId);
    }

    if (presets.length === 0) {
      container.innerHTML = `<div class="appearance-preset-empty">暂无保存的搭配方案，调好喜欢的外观后点击「存为新搭配」即可一键切换与绑定日夜默认</div>`;
      return;
    }

    container.innerHTML = presets.map(p => {
      const isAct = p.id === activeId;
      const isDayDef = p.id === dayDefId;
      const isNightDef = p.id === nightDefId;
      const swatchBg = p.bgColor || (p.baseTheme === 'dark' ? '#1c222d' : '#f4efe4');
      const swatchText = p.textColor || (p.baseTheme === 'dark' ? '#d6dce4' : '#2b2620');
      const modeLabel = p.bgMode === 'image' ? '图片' : (p.bgMode === 'paper' ? '纸纹' : '纯色');
      const themeLabel = p.baseTheme === 'dark' ? '夜间' : '日间';
      return `
        <div class="appearance-preset-card ${isAct ? 'active' : ''}" data-preset-id="${escapeHtml(p.id)}">
          <div class="ap-card-top">
            <div class="ap-card-swatch" style="background-color:${escapeHtml(swatchBg)}; color:${escapeHtml(swatchText)};">Aa</div>
            <div class="ap-card-info">
              <div class="ap-card-name-row">
                <span class="ap-card-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>
                ${isAct ? '<span class="ap-card-badge current">当前</span>' : ''}
                ${isDayDef ? '<span class="ap-card-badge day">日间默认</span>' : ''}
                ${isNightDef ? '<span class="ap-card-badge night">夜间默认</span>' : ''}
              </div>
              <div class="ap-card-meta">${themeLabel} · ${modeLabel} · ${p.fontSize}px · ${p.fontWeight || 400}${p.dialogueColorEnabled ? ' · 对话色' : ''}</div>
            </div>
          </div>
          <div class="ap-card-btns">
            <button type="button" class="btn btn-sm ${isDayDef ? 'bound-day' : ''}" data-preset-act="set-day">${isDayDef ? '取消日默认' : '设为日间默认'}</button>
            <button type="button" class="btn btn-sm ${isNightDef ? 'bound-night' : ''}" data-preset-act="set-night">${isNightDef ? '取消夜默认' : '设为夜间默认'}</button>
            <button type="button" class="btn btn-sm" data-preset-act="rename">重命名</button>
            <button type="button" class="btn btn-sm btn-danger" data-preset-act="delete">删除</button>
          </div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.appearance-preset-card').forEach(cardEl => {
      const pid = cardEl.dataset.presetId;
      cardEl.addEventListener('click', async (e) => {
        if (e.target.closest('[data-preset-act]')) return;
        const result = await applyAppearancePresetById(pid, { showSuccessToast: true, persist: true });
        if (!result) return;
        Object.assign(draft, result.nextStyle);
        draftBgImage = result.resolvedBgImage;
        draftBgImageId = result.nextStyle.bgImageId || '';
        draftBgDirty = false;
        syncBgThumbUi();
        syncModalInputsFromDraft();
        if (typeof renderFontManagerList === 'function') renderFontManagerList();
        renderPresetCards();
      });

      cardEl.querySelectorAll('[data-preset-act]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const act = btn.dataset.presetAct;
          const list = getAppearancePresets();
          const target = list.find(p => p.id === pid);
          if (!target) return;

          if (act === 'set-day') {
            state.settings.defaultLightPresetId = state.settings.defaultLightPresetId === pid ? '' : pid;
            saveVaultState(state);
            renderPresetCards();
            showToast(state.settings.defaultLightPresetId === pid ? `已将「${target.name}」设为日间默认搭配` : '已取消日间默认搭配绑定');
          } else if (act === 'set-night') {
            state.settings.defaultDarkPresetId = state.settings.defaultDarkPresetId === pid ? '' : pid;
            saveVaultState(state);
            renderPresetCards();
            showToast(state.settings.defaultDarkPresetId === pid ? `已将「${target.name}」设为夜间默认搭配` : '已取消夜间默认搭配绑定');
          } else if (act === 'rename') {
            openStackedPromptDialog({
              title: '重命名搭配方案',
              defaultValue: target.name,
              placeholder: '输入新的搭配名称',
              confirmLabel: '保存名称',
              onConfirm: async (newName) => {
                target.name = newName;
                target.updatedAt = Date.now();
                await saveVaultState(state);
                renderPresetCards();
                showToast(`已重命名为「${newName}」`);
              },
            });
          } else if (act === 'delete') {
            openStackedConfirmDialog({
              title: '确认删除搭配方案？',
              message: `确定要删除美化搭配「${target.name}」吗？仅删除参数方案本身，不会误删原始背景图或导入字体文件。`,
              confirmLabel: '确认删除',
              onConfirm: async () => {
                state.settings.appearancePresets = list.filter(p => p.id !== pid);
                if (state.settings.activeAppearancePresetId === pid) state.settings.activeAppearancePresetId = '';
                if (state.settings.defaultLightPresetId === pid) state.settings.defaultLightPresetId = '';
                if (state.settings.defaultDarkPresetId === pid) state.settings.defaultDarkPresetId = '';
                await saveVaultState(state);
                renderPresetCards();
                showToast(`已删除搭配「${target.name}」`);
              },
            });
          }
        });
      });
    });
  };

  $('ap-btn-save-preset').addEventListener('click', () => {
    const defaultName = state?.settings?.theme === 'dark' ? '夜间搭配' : '日间搭配';
    openStackedPromptDialog({
      title: '存为新搭配',
      message: '将保存当前完整的日/夜间基调、背景、亮度/模糊度、字体、色号及排版参数（仅存资源引用 ID，不重复占空间）。',
      defaultValue: `${defaultName} ${getAppearancePresets().length + 1}`,
      placeholder: '例如：暖纸书卷 / 深夜雾蓝',
      confirmLabel: '保存搭配',
      onConfirm: async (name) => {
        const bgId = await ensureDraftBgAssetId();
        const preset = buildAppearancePresetSnapshot({
          name,
          baseTheme: state?.settings?.theme || 'light',
          style: draft,
          bgImageId: bgId,
        });
        const list = getAppearancePresets();
        list.push(preset);
        state.settings.activeAppearancePresetId = preset.id;
        await saveReaderBgImage(state, draftBgImage);
        applyReaderAppearance(draft, draftBgImage);
        await saveVaultState(state);
        renderPresetCards();
        showToast(`已保存新搭配「${preset.name}」`);
      },
    });
  });

  $('ap-btn-update-preset').addEventListener('click', async () => {
    const activeId = state?.settings?.activeAppearancePresetId || '';
    const list = getAppearancePresets();
    const idx = list.findIndex(p => p.id === activeId);
    if (idx === -1) {
      showToast('请先选择或新建一个搭配方案');
      return;
    }
    const existing = list[idx];
    const bgId = await ensureDraftBgAssetId();
    list[idx] = buildAppearancePresetSnapshot({
      id: existing.id,
      name: existing.name,
      baseTheme: state?.settings?.theme || existing.baseTheme || 'light',
      style: draft,
      bgImageId: bgId,
      createdAt: existing.createdAt,
    });
    await saveReaderBgImage(state, draftBgImage);
    applyReaderAppearance(draft, draftBgImage);
    await saveVaultState(state);
    renderPresetCards();
    showToast(`已更新搭配「${existing.name}」`);
  });

  const syncLive = () => applyReaderAppearance(draft, draftBgImage);
  syncBgThumbUi();
  syncLive();
  renderPresetCards();

  $('modal-body').querySelectorAll('[data-bg-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.bgPreset;
      draftBgImage = '';
      draftBgImageId = '';
      draftBgDirty = false;
      draft.bgImageId = '';
      draft.hasBgImage = false;
      draft.bgBrightness = 100;
      draft.bgBlur = 0;
      $('ap-bg-brightness').value = '100';
      $('ap-bg-bright-val').textContent = '100%';
      $('ap-bg-blur').value = '0';
      $('ap-bg-blur-val').textContent = '0px';

      if (preset === 'paper') {
        draft.bgColor = '#f4efe4';
        draft.textColor = '#2b2620';
        draft.paperTexture = true;
        $('ap-bg-color').value = '#f4efe4';
        $('ap-bg-hex').value = '#F4EFE4';
        $('ap-bg-hex').classList.remove('invalid');
        $('ap-bg-val').textContent = '自定义';
        $('ap-text-color').value = '#2b2620';
        $('ap-text-hex').value = '#2B2620';
        $('ap-text-hex').classList.remove('invalid');
        $('ap-text-val').textContent = '自定义';
        $('ap-paper-tex').checked = true;
      } else if (preset === 'night') {
        draft.bgColor = '#1c222d';
        draft.textColor = '#d6dce4';
        draft.paperTexture = false;
        $('ap-bg-color').value = '#1c222d';
        $('ap-bg-hex').value = '#1C222D';
        $('ap-bg-hex').classList.remove('invalid');
        $('ap-bg-val').textContent = '自定义';
        $('ap-text-color').value = '#d6dce4';
        $('ap-text-hex').value = '#D6DCE4';
        $('ap-text-hex').classList.remove('invalid');
        $('ap-text-val').textContent = '自定义';
        $('ap-paper-tex').checked = false;
      } else {
        draft.bgColor = '';
        draft.textColor = '';
        draft.paperTexture = true;
        $('ap-bg-color').value = defBg;
        $('ap-bg-hex').value = defBg.toUpperCase();
        $('ap-bg-hex').classList.remove('invalid');
        $('ap-bg-val').textContent = '跟随主题';
        $('ap-text-color').value = defText;
        $('ap-text-hex').value = defText.toUpperCase();
        $('ap-text-hex').classList.remove('invalid');
        $('ap-text-val').textContent = '跟随主题';
        $('ap-paper-tex').checked = true;
      }
      syncBgThumbUi();
      syncLive();
    });
  });

  $('ap-btn-upload-bg').addEventListener('click', () => $('ap-bg-file-input').click());
  $('ap-bg-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      draftBgImage = await readAndOptimizeBgImage(file);
      draftBgImageId = '';
      draftBgDirty = true;
      draft.bgImageId = '';
      draft.hasBgImage = true;
      syncBgThumbUi();
      syncLive();
      showToast('已载入背景图预览，点击「保存外观设置」或「存为新搭配」即可永久保存');
    } catch (err) {
      showToast(err.message || '图片加载失败');
    }
  });

  $('ap-btn-clear-bg').addEventListener('click', () => {
    draftBgImage = '';
    draftBgImageId = '';
    draftBgDirty = false;
    draft.bgImageId = '';
    draft.hasBgImage = false;
    syncBgThumbUi();
    syncLive();
  });

  $('ap-bg-brightness').addEventListener('input', (e) => {
    draft.bgBrightness = Number(e.target.value);
    $('ap-bg-bright-val').textContent = `${draft.bgBrightness}%`;
    syncLive();
  });

  $('ap-bg-blur').addEventListener('input', (e) => {
    draft.bgBlur = Number(e.target.value);
    $('ap-bg-blur-val').textContent = `${draft.bgBlur}px`;
    syncLive();
  });

  $('ap-bg-color').addEventListener('input', (e) => {
    draft.bgColor = e.target.value;
    $('ap-bg-hex').value = draft.bgColor.toUpperCase();
    $('ap-bg-hex').classList.remove('invalid');
    $('ap-bg-val').textContent = '自定义';
    syncLive();
  });
  $('ap-bg-hex').addEventListener('input', (e) => {
    const norm = normalizeHexColor(e.target.value);
    if (norm) {
      e.target.classList.remove('invalid');
      draft.bgColor = norm;
      $('ap-bg-color').value = norm;
      $('ap-bg-val').textContent = '自定义';
      syncLive();
    } else {
      e.target.classList.toggle('invalid', e.target.value.trim().length > 0);
    }
  });
  $('ap-bg-reset').addEventListener('click', () => {
    draft.bgColor = '';
    $('ap-bg-color').value = defBg;
    $('ap-bg-hex').value = defBg.toUpperCase();
    $('ap-bg-hex').classList.remove('invalid');
    $('ap-bg-val').textContent = '跟随主题';
    syncLive();
  });
  $('ap-paper-tex').addEventListener('change', (e) => {
    draft.paperTexture = e.target.checked;
    syncLive();
  });

  $('ap-text-color').addEventListener('input', (e) => {
    draft.textColor = e.target.value;
    $('ap-text-hex').value = draft.textColor.toUpperCase();
    $('ap-text-hex').classList.remove('invalid');
    $('ap-text-val').textContent = '自定义';
    syncLive();
  });
  $('ap-text-hex').addEventListener('input', (e) => {
    const norm = normalizeHexColor(e.target.value);
    if (norm) {
      e.target.classList.remove('invalid');
      draft.textColor = norm;
      $('ap-text-color').value = norm;
      $('ap-text-val').textContent = '自定义';
      syncLive();
    } else {
      e.target.classList.toggle('invalid', e.target.value.trim().length > 0);
    }
  });
  $('ap-text-reset').addEventListener('click', () => {
    draft.textColor = '';
    $('ap-text-color').value = defText;
    $('ap-text-hex').value = defText.toUpperCase();
    $('ap-text-hex').classList.remove('invalid');
    $('ap-text-val').textContent = '跟随主题';
    syncLive();
  });

  const renderFontManagerList = () => {
    const listEl = $('ap-font-list');
    if (!listEl) return;
    const builtins = [
      { key: 'serif', name: '纸质书衬线体 (Serif)', meta: '内置 · 默认', custom: false },
      { key: 'sans', name: '现代无衬线体 (Sans)', meta: '内置', custom: false },
      { key: 'system', name: '系统默认字体 (System)', meta: '内置', custom: false },
    ];
    const customItems = (customFontsMeta || []).map(f => ({
      key: `custom:${f.id}`,
      id: f.id,
      name: f.name,
      meta: `本地字体 · ${(f.format || 'font').toUpperCase()} · ${formatBytesLabel(f.size)}`,
      custom: true,
    }));
    const allItems = [...builtins, ...customItems];

    listEl.innerHTML = allItems.map(item => {
      const isActive = draft.fontFamily === item.key;
      return `
        <div class="appearance-font-item ${isActive ? 'active' : ''}" data-font-key="${escapeHtml(item.key)}">
          <div class="appearance-font-item-main">
            <div class="appearance-font-item-name">${escapeHtml(item.name)}</div>
            <div class="appearance-font-item-meta">${escapeHtml(item.meta)}</div>
          </div>
          <div class="appearance-font-item-actions">
            ${isActive ? '<span class="appearance-font-badge">当前</span>' : ''}
            ${item.custom ? `<button type="button" class="btn btn-sm btn-danger" data-del-font-id="${escapeHtml(item.id)}" style="padding:3px 8px; font-size:11.5px;">删除</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.appearance-font-item').forEach(row => {
      row.addEventListener('click', async (e) => {
        if (e.target.closest('[data-del-font-id]')) return;
        const key = row.dataset.fontKey;
        if (!key) return;
        if (key.startsWith('custom:')) {
          const id = key.slice('custom:'.length);
          try {
            const loaded = await ensureCustomFontLoaded(id);
            if (!loaded) {
              showToast('字体数据缺失或加载失败，已回退默认字体');
              return;
            }
          } catch (err) {
            showToast('字体加载失败: ' + (err?.message || err));
            return;
          }
        }
        draft.fontFamily = key;
        renderFontManagerList();
        syncLive();
      });
    });

    listEl.querySelectorAll('[data-del-font-id]').forEach(delBtn => {
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fontId = delBtn.dataset.delFontId;
        const target = customFontsMeta.find(f => f.id === fontId);
        if (!target) return;
        openStackedConfirmDialog({
          title: '确认删除导入字体？',
          message: `确定要删除字体「${target.name}」吗？${draft.fontFamily === `custom:${fontId}` ? '删除后将自动平滑回退到默认字体（纸质书衬线体）。' : ''}`,
          confirmLabel: '确认删除',
          onConfirm: async () => {
            customFontsMeta = await deleteCustomFont(fontId);
            loadedCustomFontFamilies.delete(fontId);
            const wasDraftActive = draft.fontFamily === `custom:${fontId}`;
            const wasSavedActive = state?.settings?.readerStyle?.fontFamily === `custom:${fontId}`;
            if (wasDraftActive) {
              draft.fontFamily = 'serif';
            }
            if (wasSavedActive) {
              state.settings.readerStyle.fontFamily = 'serif';
              initial.fontFamily = 'serif';
              await saveVaultState(state);
            }
            renderFontManagerList();
            syncLive();
            showToast(wasDraftActive || wasSavedActive ? `已删除「${target.name}」，已回退到默认字体` : `已删除字体「${target.name}」`);
          },
        });
      });
    });
  };

  renderFontManagerList();

  $('ap-btn-import-font').addEventListener('click', () => $('ap-font-file-input').click());
  $('ap-font-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const extMatch = String(file.name || '').match(/\.(ttf|otf|woff2|woff)$/i);
    const format = extMatch ? extMatch[1].toLowerCase() : 'ttf';
    const baseName = String(file.name || '自定义字体').replace(/\.(ttf|otf|woff2|woff)$/i, '').trim() || '自定义字体';
    try {
      const buffer = await file.arrayBuffer();
      if (!buffer || buffer.byteLength === 0) {
        throw new Error('所选字体文件为空');
      }
      // Verify browser can parse & load the font before persisting
      const tempFamily = `STVaultFontProbe_${Date.now()}`;
      const probeFace = new FontFace(tempFamily, buffer.slice(0));
      await probeFace.load();

      const meta = await saveCustomFont({
        name: baseName,
        format,
        mime: file.type || `font/${format}`,
        buffer,
      });
      // Register final face name immediately
      const realFamily = getSafeCssFontFamilyName(meta.id);
      const realFace = new FontFace(realFamily, buffer.slice(0));
      await realFace.load();
      document.fonts.add(realFace);
      loadedCustomFontFamilies.set(meta.id, realFamily);

      customFontsMeta = [...customFontsMeta, meta];
      draft.fontFamily = `custom:${meta.id}`;
      renderFontManagerList();
      syncLive();
      showToast(`已导入并应用字体「${meta.name}」，点击「保存外观设置」持久化选择`);
    } catch (err) {
      console.error('[ST Vault] Font import failed:', err);
      showToast('字体导入失败，请确认文件为有效的 TTF/OTF/WOFF/WOFF2 字体');
    }
  });

  $('ap-dialogue-enabled').addEventListener('change', (e) => {
    draft.dialogueColorEnabled = e.target.checked;
    $('ap-dialogue-val').textContent = draft.dialogueColorEnabled ? '已启用' : '已关闭';
    syncLive();
  });
  $('ap-dialogue-color').addEventListener('input', (e) => {
    draft.dialogueColor = e.target.value;
    draft.dialogueColorEnabled = true;
    $('ap-dialogue-enabled').checked = true;
    $('ap-dialogue-hex').value = draft.dialogueColor.toUpperCase();
    $('ap-dialogue-hex').classList.remove('invalid');
    $('ap-dialogue-val').textContent = '已启用';
    syncLive();
  });
  $('ap-dialogue-hex').addEventListener('input', (e) => {
    const norm = normalizeHexColor(e.target.value);
    if (norm) {
      e.target.classList.remove('invalid');
      draft.dialogueColor = norm;
      draft.dialogueColorEnabled = true;
      $('ap-dialogue-enabled').checked = true;
      $('ap-dialogue-color').value = norm;
      $('ap-dialogue-val').textContent = '已启用';
      syncLive();
    } else {
      e.target.classList.toggle('invalid', e.target.value.trim().length > 0);
    }
  });
  $('ap-dialogue-reset').addEventListener('click', () => {
    draft.dialogueColor = '';
    $('ap-dialogue-color').value = draft.quoteColor || defQuote;
    $('ap-dialogue-hex').value = (draft.quoteColor || defQuote).toUpperCase();
    $('ap-dialogue-hex').classList.remove('invalid');
    $('ap-dialogue-val').textContent = draft.dialogueColorEnabled ? '已启用' : '已关闭';
    syncLive();
  });

  $('ap-font-size').addEventListener('input', (e) => {
    draft.fontSize = Number(e.target.value);
    $('ap-size-val').textContent = `${draft.fontSize}px`;
    syncLive();
  });

  $('ap-line-height').addEventListener('input', (e) => {
    draft.lineHeight = Number(e.target.value);
    $('ap-lh-val').textContent = draft.lineHeight.toFixed(2);
    syncLive();
  });

  $('ap-para-spacing').addEventListener('input', (e) => {
    draft.paraSpacing = Number(e.target.value);
    $('ap-para-val').textContent = `${draft.paraSpacing.toFixed(2)}em`;
    syncLive();
  });

  $('ap-page-pad').addEventListener('input', (e) => {
    draft.pagePaddingX = Number(e.target.value);
    $('ap-pad-val').textContent = `${draft.pagePaddingX}px`;
    syncLive();
  });

  $('ap-font-weight').addEventListener('input', (e) => {
    draft.fontWeight = Number(e.target.value);
    $('ap-weight-val').textContent = formatFontWeightLabel(draft.fontWeight);
    syncLive();
  });
}

function setImmersiveMode(active) {
  const on = Boolean(active);
  document.body.classList.toggle('immersive-reading', on);
  if (!on) {
    document.body.classList.remove('immersive-chrome-hidden');
  } else {
    document.body.classList.remove('immersive-chrome-hidden');
  }
  syncNativeSystemBarAppearance();
}

function openStackedConfirmDialog({ title = '确认操作', message = '', confirmLabel = '确认', cancelLabel = '取消', onConfirm }) {
  const existing = document.getElementById('stacked-confirm-backdrop');
  if (existing) existing.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'stacked-confirm-backdrop';
  backdrop.className = 'stacked-confirm-backdrop';
  backdrop.innerHTML = `
    <div class="stacked-confirm-dialog" role="alertdialog" aria-modal="true">
      <div class="stacked-confirm-header">${escapeHtml(title)}</div>
      <div class="stacked-confirm-body">${escapeHtml(message)}</div>
      <div class="stacked-confirm-footer">
        <button type="button" class="btn" data-sc-act="cancel">${escapeHtml(cancelLabel)}</button>
        <button type="button" class="btn btn-danger" data-sc-act="confirm">${escapeHtml(confirmLabel)}</button>
      </div>
    </div>
  `;

  const close = () => backdrop.remove();
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector('[data-sc-act="cancel"]').addEventListener('click', close);
  backdrop.querySelector('[data-sc-act="confirm"]').addEventListener('click', async () => {
    close();
    if (typeof onConfirm === 'function') await onConfirm();
  });
  document.body.appendChild(backdrop);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(message) {
  const stack = $('toast-stack');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 2800);
}

async function copyTextSafely(text) {
  const value = String(text ?? '');
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch (_) {
      // Fall through to execCommand fallback for Android WebView / restricted contexts
    }
  }
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.left = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, value.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (_) {
    ok = false;
  }
  ta.remove();
  return ok;
}

function extractFloorCopyText(oneBased) {
  const archive = getCurrentArchive();
  if (!archive || !Array.isArray(archive.messages)) return '';
  const idx = Math.max(0, Math.min(archive.messages.length - 1, Math.round(oneBased) - 1));
  const floor = archive.messages[idx];
  if (!floor) return '';

  const stream = $('reader-stream');
  const cards = stream ? stream.querySelectorAll('.floor-card') : [];
  const card = cards[idx] || null;
  if (card) {
    const host = card.querySelector('.floor-shadow-host');
    if (host && host.shadowRoot) {
      return extractCleanFloorText(host);
    }
  }

  const swipes = Array.isArray(floor.swipes) ? floor.swipes : [];
  const swipeIdx = typeof floor.swipe_id === 'number' ? floor.swipe_id : 0;
  return String((swipes[swipeIdx] !== undefined ? swipes[swipeIdx] : floor.mes) || '');
}

async function copyFloorByNumber(oneBased) {
  const archive = getCurrentArchive();
  if (!archive || !Array.isArray(archive.messages) || archive.messages.length === 0) return;
  const target = Math.max(1, Math.min(archive.messages.length, Math.round(oneBased)));
  const text = extractFloorCopyText(target);
  if (!text) {
    showToast(`#${target} 楼暂无可复制内容`);
    return;
  }
  const ok = await copyTextSafely(text);
  showToast(ok ? `已复制 #${target} 楼` : '复制失败，请长按正文手动复制');
}

/* -------------------- Modal Helper -------------------- */
function openModal({ title, bodyHtml, footerButtons = [], footerClassName = '' }) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml;
  const footer = $('modal-footer');
  footer.className = footerClassName ? `modal-footer ${footerClassName}` : 'modal-footer';
  footer.innerHTML = '';
  for (const btnCfg of footerButtons) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn ${btnCfg.className || ''}`.trim();
    b.textContent = btnCfg.label;
    b.addEventListener('click', () => btnCfg.onClick());
    footer.appendChild(b);
  }
  $('modal-backdrop').classList.add('open');
}

function closeModal() {
  $('modal-backdrop').classList.remove('open');
}

function openDangerConfirmModal({ title = '确认删除', message, confirmLabel = '确认删除', onConfirm, onCancel = null }) {
  openModal({
    title,
    bodyHtml: `
      <p style="margin:0; font-size:13.5px; line-height:1.65; color:var(--text-primary);">
        ${escapeHtml(message)}
      </p>
    `,
    footerButtons: [
      {
        label: '取消',
        onClick: () => {
          closeModal();
          if (typeof onCancel === 'function') onCancel();
        },
      },
      {
        label: confirmLabel,
        className: 'btn-danger',
        onClick: async () => {
          closeModal();
          await onConfirm();
        },
      },
    ],
  });
}

/* -------------------- Theme & Navigation -------------------- */
function applyAppTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  $('theme-label').textContent = next === 'light' ? '日间' : '夜间';
  state.settings.theme = next;
  syncNativeSystemBarAppearance();
}

function switchMainView(targetViewId) {
  document.querySelectorAll('.view-pane').forEach(p => {
    p.classList.toggle('active', p.id === targetViewId);
  });
  document.querySelectorAll('.side-rail .nav-btn[data-target]').forEach(b => {
    b.classList.toggle('active', b.dataset.target === targetViewId);
  });
  if (targetViewId === 'view-regex') {
    renderRegexList();
    updateSandboxPreview();
  } else if (targetViewId === 'view-css') {
    renderCssStudio();
  } else if (targetViewId === 'view-sync') {
    renderSyncStats();
  } else if (targetViewId === 'view-library') {
    renderReader();
  }
}

/* -------------------- 3-Level Library: Character > Group > Archive -------------------- */
function getCurrentArchive() {
  return state.archives.find(a => a.id === currentArchiveId) || null;
}

function getCharacterById(charId) {
  return (state.characters || []).find(c => c.id === charId) || null;
}

function getCharacterGroupName(character, groupId) {
  if (!character) return DEFAULT_GROUP_NAME;
  const g = (character.groups || []).find(x => x.id === groupId);
  return g ? g.name : DEFAULT_GROUP_NAME;
}

function getCharacterLocalRules(charId) {
  if (!charId) return [];
  return (state.regexRules || []).filter(r => r.bindType === 'character' && r.characterId === charId);
}

function getGlobalRegexRules() {
  return (state.regexRules || []).filter(r => r.bindType !== 'character');
}

function getEffectiveRulesForArchive(archive) {
  const globalRules = getGlobalRegexRules();
  if (!archive) return globalRules;
  const charRules = getCharacterLocalRules(archive.characterId);
  return [...globalRules, ...charRules];
}

function getRunnableRulesForArchive(archive) {
  return getEffectiveRulesForArchive(archive).filter(r => isRuleGroupEnabled(state, r));
}

function getCssForArchive(archive) {
  const themeId = (archive && archive.cssThemeId) || state.settings.defaultCssThemeId;
  const found = state.cssThemes.find(t => t.id === themeId) || state.cssThemes[0];
  return {
    themeId: found ? found.id : '',
    globalCss: found ? found.css : '',
    archiveCss: (archive && archive.customCss) || '',
  };
}

function openCharacterGroupsView(charId) {
  selectedCharacterId = charId;
  const charObj = getCharacterById(charId);
  // Default group is ALWAYS expanded directly; custom groups start collapsed when entering character
  collapsedArchiveGroupIds.clear();
  if (charObj) {
    for (const g of charObj.groups || []) {
      if (!g.isDefault) collapsedArchiveGroupIds.add(g.id);
    }
  }
  renderArchiveList();
}

function renderArchiveCardHtml(a, { showBreadcrumb = false } = {}) {
  const floorCount = (a.messages || []).length;
  const lastMsg = floorCount > 0 ? a.messages[floorCount - 1].mes : '暂无内容';
  const cleanPreview = (lastMsg || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 72);
  const charObj = getCharacterById(a.characterId);
  const groupName = getCharacterGroupName(charObj, a.groupId);
  const selectedClass = a.id === currentArchiveId ? 'selected' : '';

  return `
    <article class="archive-card ${selectedClass}" data-arch-id="${escapeHtml(a.id)}">
      <div class="archive-card-body">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
          <h3 class="archive-card-title" style="margin:0;">${escapeHtml(a.title)}</h3>
          <button type="button" class="icon-btn" data-arch-edit="${escapeHtml(a.id)}" title="重命名 / 移动位置" style="font-size:11.5px; flex-shrink:0;">管理</button>
        </div>
        <p class="archive-card-preview" style="margin-top:3px;">${escapeHtml(cleanPreview || '空记录')}</p>
        <div class="archive-card-meta">
          ${showBreadcrumb ? `<span class="meta-tag">${escapeHtml(charObj?.name || a.charName || '未命名')} / ${escapeHtml(groupName)}</span>` : ''}
          <span>${floorCount} 楼</span>
        </div>
      </div>
    </article>
  `;
}

function bindArchiveCardEvents(container) {
  container.querySelectorAll('.archive-card[data-arch-id]').forEach(card => {
    card.addEventListener('click', () => {
      currentArchiveId = card.dataset.archId;
      renderedFloorLimit = 60;
      $('view-library').setAttribute('data-mobile-detail', 'true');
      renderArchiveList();
      renderReader();
      $('reader-scroll-container').scrollTop = 0;
    });
  });

  container.querySelectorAll('[data-arch-edit]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const arch = state.archives.find(a => a.id === btn.dataset.archEdit);
      if (arch) openArchiveSettingsModal(arch);
    });
  });
}

function renderFolderChips() {
  // Compatibility shim; 3-level sidebar is rendered by renderArchiveList()
}

function highlightPlainSnippet(rawText, query) {
  const clean = String(rawText || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const q = String(query || '').trim();
  if (!q) return escapeHtml(clean.slice(0, 80));
  const idx = clean.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return escapeHtml(clean.slice(0, 80));

  const start = Math.max(0, idx - 22);
  const end = Math.min(clean.length, idx + q.length + 34);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  const before = escapeHtml(clean.slice(start, idx));
  const hit = escapeHtml(clean.slice(idx, idx + q.length));
  const after = escapeHtml(clean.slice(idx + q.length, end));
  return `${prefix}${before}<mark class="search-hit-mark">${hit}</mark>${after}${suffix}`;
}

function openEditCharacterNoteModal(charObj) {
  if (!charObj) return;
  openModal({
    title: `角色备注 · ${charObj.name}`,
    bodyHtml: `
      <div class="form-group" style="margin-bottom:4px;">
        <label class="form-label" for="m-char-note-input">备注内容（留空保存即清空备注，支持在顶部搜索框按备注搜索）</label>
        <textarea id="m-char-note-input" class="textarea-field" rows="4" placeholder="例如：主线完结 / 高冷学者 / 二周目待续...">${escapeHtml(charObj.note || '')}</textarea>
      </div>
    `,
    footerButtons: [
      ...(charObj.note ? [{
        label: '清空备注',
        className: 'btn-danger',
        onClick: async () => {
          updateCharacterNote(state, charObj.id, '');
          await saveVaultState(state);
          closeModal();
          renderArchiveList();
          showToast(`已清空「${charObj.name}」的备注`);
        },
      }] : []),
      { label: '取消', onClick: closeModal },
      {
        label: '保存备注',
        className: 'btn-primary',
        onClick: async () => {
          const val = $('m-char-note-input').value.trim();
          updateCharacterNote(state, charObj.id, val);
          await saveVaultState(state);
          closeModal();
          renderArchiveList();
          showToast(val ? `已保存「${charObj.name}」的备注` : `已清空「${charObj.name}」的备注`);
        },
      },
    ],
  });
}

function renderArchiveList() {
  const container = $('archive-list-container');
  const charNavBar = $('char-nav-bar');
  const q = searchQuery.trim().toLowerCase();

  // 1. Global Search Mode across Characters, Notes, Groups, Titles & Content (with hit snippets & jump-to-floor)
  if (q) {
    charNavBar.style.display = 'none';
    const rawQuery = searchQuery.trim();
    const results = [];

    for (const a of state.archives) {
      const charObj = getCharacterById(a.characterId);
      const groupName = getCharacterGroupName(charObj, a.groupId);
      const titleHit = (a.title || '').toLowerCase().includes(q);
      const charHit = (charObj?.name || a.charName || '').toLowerCase().includes(q);
      const charNoteHit = (charObj?.note || '').toLowerCase().includes(q);
      const groupHit = groupName.toLowerCase().includes(q);

      const floorHits = [];
      (a.messages || []).forEach((m, idx) => {
        if ((m.mes || '').toLowerCase().includes(q)) {
          floorHits.push({ floorIdx: idx, mes: m.mes });
        }
      });

      if (titleHit || charHit || charNoteHit || groupHit || floorHits.length > 0) {
        results.push({ archive: a, charObj, groupName, floorHits, charNoteHit });
      }
    }

    // Also include characters whose note matches search even if they currently have 0 archives
    const matchedCharOnly = (state.characters || []).filter(c =>
      (c.note || '').toLowerCase().includes(q) &&
      !results.some(r => r.charObj && r.charObj.id === c.id)
    );

    if (results.length === 0 && matchedCharOnly.length === 0) {
      container.innerHTML = `<div class="empty-state" style="padding:28px 12px;"><p>没有匹配的归档、角色备注或正文内容</p></div>`;
      return;
    }

    const charOnlyHtml = matchedCharOnly.map(c => `
      <article class="st-char-card ${c.pinned ? 'is-pinned' : ''}" data-search-char-id="${escapeHtml(c.id)}">
        <div class="st-char-main">
          <div class="st-char-name-row">
            <h3 class="st-char-name">${highlightPlainSnippet(c.name, rawQuery)}</h3>
            <span class="meta-tag" style="font-size:10.5px;">备注命中</span>
          </div>
          <div class="st-char-note">${highlightPlainSnippet(c.note, rawQuery)}</div>
        </div>
      </article>
    `).join('');

    const archiveResultsHtml = results.map(({ archive: a, charObj, groupName, floorHits, charNoteHit }) => {
      const selectedClass = a.id === currentArchiveId ? 'selected' : '';
      const firstHit = floorHits[0] || null;
      const noteHitHtml = charNoteHit && charObj?.note
        ? `<div class="search-hit-snippet">备注：${highlightPlainSnippet(charObj.note, rawQuery)}</div>`
        : '';
      const snippetHtml = firstHit
        ? `<div class="search-hit-snippet"><span style="color:var(--accent); font-family:var(--font-mono);">#${firstHit.floorIdx + 1}</span> ${highlightPlainSnippet(firstHit.mes, rawQuery)}${floorHits.length > 1 ? ` <span style="color:var(--text-muted);">(共命中 ${floorHits.length} 楼)</span>` : ''}</div>`
        : '';

      return `
        <article class="archive-card ${selectedClass}" data-search-arch-id="${escapeHtml(a.id)}" data-hit-floor="${firstHit ? firstHit.floorIdx : -1}">
          <div class="archive-card-body">
            <h3 class="archive-card-title" style="margin:0;">${highlightPlainSnippet(a.title, rawQuery)}</h3>
            <div class="archive-card-meta" style="margin-top:4px;">
              <span class="meta-tag">${escapeHtml(charObj?.name || a.charName || '未命名')} / ${escapeHtml(groupName)}</span>
              <span>${(a.messages || []).length} 楼</span>
            </div>
            ${noteHitHtml}
            ${snippetHtml}
          </div>
        </article>
      `;
    }).join('');

    container.innerHTML = charOnlyHtml + archiveResultsHtml;

    container.querySelectorAll('[data-search-char-id]').forEach(card => {
      card.addEventListener('click', () => {
        searchQuery = '';
        $('search-archives-input').value = '';
        openCharacterGroupsView(card.dataset.searchCharId);
      });
    });

    container.querySelectorAll('[data-search-arch-id]').forEach(card => {
      card.addEventListener('click', () => {
        const archId = card.dataset.searchArchId;
        const hitFloorIdx = Number(card.dataset.hitFloor);
        currentArchiveId = archId;
        $('view-library').setAttribute('data-mobile-detail', 'true');

        if (hitFloorIdx >= 0) {
          // Open in-page search with same query & jump straight to the matched floor!
          inPageSearchOpen = true;
          inPageSearchQuery = rawQuery;
          $('inpage-search-bar').style.display = 'flex';
          $('inpage-search-input').value = rawQuery;
          renderedFloorLimit = Math.max(renderedFloorLimit, hitFloorIdx + 25);
          renderArchiveList();
          renderReader();
          jumpToFloor(hitFloorIdx + 1, { instant: true });
        } else {
          renderedFloorLimit = 60;
          renderArchiveList();
          renderReader();
          $('reader-scroll-container').scrollTop = 0;
        }
      });
    });
    return;
  }

  // Ensure selectedCharacterId still exists
  if (selectedCharacterId && !getCharacterById(selectedCharacterId)) {
    selectedCharacterId = null;
  }

  // 2. Level 1: Character List View (SillyTavern-inspired square avatar + note + multi-pin + delete with confirm)
  if (!selectedCharacterId) {
    charNavBar.style.display = 'none';
    if (!state.characters || state.characters.length === 0) {
      container.innerHTML = `<div class="empty-state" style="padding:28px 12px;"><p>暂无角色归档，请点击右上角「+ 新建」或「导入」</p></div>`;
      return;
    }

    const sortedCharacters = [...state.characters].sort((a, b) => {
      const ap = Boolean(a.pinned);
      const bp = Boolean(b.pinned);
      if (ap !== bp) return bp ? 1 : -1;
      if (ap && bp) return (b.pinnedAt || 0) - (a.pinnedAt || 0);
      return 0;
    });

    container.innerHTML = sortedCharacters.map(c => {
      const charArchives = state.archives.filter(a => a.characterId === c.id);
      const totalFloors = charArchives.reduce((sum, a) => sum + (Array.isArray(a.messages) ? a.messages.length : 0), 0);
      const totalGroups = Math.max(1, (c.groups || []).length);
      const localRxCount = getCharacterLocalRules(c.id).length;
      const isPinned = Boolean(c.pinned);
      const noteText = String(c.note || '').trim();

      return `
        <article class="st-char-card ${isPinned ? 'is-pinned' : ''}" data-char-id="${escapeHtml(c.id)}">
          <div class="st-char-main">
            <div class="st-char-name-row">
              <h3 class="st-char-name">${escapeHtml(c.name)}</h3>
              ${isPinned ? '<span class="char-pin-badge">置顶</span>' : ''}
            </div>
            ${noteText ? `<div class="st-char-note" title="${escapeHtml(noteText)}">${escapeHtml(noteText)}</div>` : ''}
            <div class="st-char-stats">
              <span>${charArchives.length} 篇 · 共 ${totalFloors} 楼</span>
              <span class="stat-dot">·</span>
              <span>${totalGroups} 个分组</span>
              ${localRxCount > 0 ? `<button type="button" class="char-rx-link" data-jump-char-rx="${escapeHtml(c.id)}" title="查看该角色的局部正则">正则 ${localRxCount}</button>` : ''}
            </div>
          </div>
          <div class="st-char-actions">
            <button
              type="button"
              class="char-action-btn note-btn ${noteText ? 'has-note' : ''}"
              data-note-char="${escapeHtml(c.id)}"
              title="${noteText ? '编辑角色备注' : '添加角色备注'}"
              aria-label="编辑角色备注"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 20h9"/>
                <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>
              </svg>
            </button>
            <button
              type="button"
              class="char-action-btn pin-btn ${isPinned ? 'active' : ''}"
              data-pin-char="${escapeHtml(c.id)}"
              title="${isPinned ? '取消置顶角色' : '置顶角色'}"
              aria-label="${isPinned ? '取消置顶角色' : '置顶角色'}"
            >
              <svg viewBox="0 0 24 24" fill="${isPinned ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 17v5"/>
                <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1z"/>
              </svg>
            </button>
            <button
              type="button"
              class="char-action-btn del-btn"
              data-del-char="${escapeHtml(c.id)}"
              title="删除该角色及其下所有记录"
              aria-label="删除角色"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 6h18"/>
                <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/>
                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>
                <line x1="10" y1="11" x2="10" y2="17"/>
                <line x1="14" y1="11" x2="14" y2="17"/>
              </svg>
            </button>
          </div>
        </article>
      `;
    }).join('');

    container.querySelectorAll('[data-char-id]').forEach(card => {
      card.addEventListener('click', () => openCharacterGroupsView(card.dataset.charId));
    });

    container.querySelectorAll('[data-note-char]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ch = getCharacterById(btn.dataset.noteChar);
        if (ch) openEditCharacterNoteModal(ch);
      });
    });

    container.querySelectorAll('[data-pin-char]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const charId = btn.dataset.pinChar;
        const ch = getCharacterById(charId);
        if (!ch) return;
        const nowPinned = toggleCharacterPin(state, charId);
        await saveVaultState(state);
        renderArchiveList();
        showToast(nowPinned ? `已置顶角色「${ch.name}」` : `已取消置顶「${ch.name}」`);
      });
    });

    container.querySelectorAll('[data-del-char]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ch = getCharacterById(btn.dataset.delChar);
        if (!ch) return;
        const charArchives = state.archives.filter(a => a.characterId === ch.id);
        const totalFloors = charArchives.reduce((sum, a) => sum + (a.messages?.length || 0), 0);
        const customGroupsCount = (ch.groups || []).filter(g => !g.isDefault).length;
        const localRxCount = getCharacterLocalRules(ch.id).length;

        const details = [`${charArchives.length} 篇聊天记录（共 ${totalFloors} 楼）`];
        if (customGroupsCount > 0) details.push(`${customGroupsCount} 个自定义分组`);
        if (localRxCount > 0) details.push(`${localRxCount} 条角色局部正则`);

        openModal({
          title: `确认删除角色「${ch.name}」？`,
          bodyHtml: `
            <div style="background:var(--danger-soft); border:1px solid hsla(4, 66%, 56%, 0.35); border-radius:var(--radius-md); padding:12px 14px; margin-bottom:10px;">
              <div style="font-weight:650; color:var(--danger); margin-bottom:4px;">高危操作警示：将同步清理该角色下全部数据</div>
              <div style="font-size:13px; line-height:1.6; color:var(--text-primary);">
                确认删除角色 <strong>「${escapeHtml(ch.name)}」</strong> 吗？<br />
                删除后将一并永久清理其下的 <strong>${escapeHtml(details.join('、'))}</strong>，此操作不可撤销！
              </div>
            </div>
          `,
          footerButtons: [
            { label: '取消', onClick: closeModal },
            {
              label: '确认删除角色',
              className: 'btn-danger',
              onClick: async () => {
                const res = deleteCharacter(state, ch.id);
                if (selectedCharacterId === ch.id) {
                  selectedCharacterId = null;
                }
                if (regexSelectedCharId === ch.id) {
                  regexSelectedCharId = state.characters[0]?.id || null;
                }
                if (!state.archives.some(a => a.id === currentArchiveId)) {
                  currentArchiveId = state.archives[0]?.id || null;
                }
                await saveVaultState(state);
                closeModal();
                renderArchiveList();
                renderReader();
                renderSyncStats();
                showToast(`已删除角色「${ch.name}」及其下 ${res ? res.removedArchivesCount : 0} 篇记录`);
              },
            },
          ],
        });
      });
    });

    container.querySelectorAll('[data-jump-char-rx]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        regexBindTab = 'character';
        regexSelectedCharId = btn.dataset.jumpCharRx;
        switchMainView('view-regex');
      });
    });
    return;
  }

  // 3. Level 2: Inside Character -> All groups (including Default Group) are collapsible; Default Group starts expanded
  const charObj = getCharacterById(selectedCharacterId);
  charNavBar.style.display = 'flex';
  $('char-nav-title').textContent = charObj.name;
  const noteBtnEl = $('btn-edit-char-note');
  if (noteBtnEl) {
    noteBtnEl.title = charObj.note ? `备注：${charObj.note}` : '新增或编辑当前角色备注';
    noteBtnEl.classList.toggle('btn-toggle', Boolean(charObj.note));
    noteBtnEl.classList.toggle('on', Boolean(charObj.note));
  }

  const charArchives = state.archives.filter(a => a.characterId === charObj.id);
  const orderedGroups = [...(charObj.groups || [])].sort((a, b) => {
    if (a.isDefault) return -1;
    if (b.isDefault) return 1;
    return (a.order ?? 0) - (b.order ?? 0);
  });

  container.innerHTML = orderedGroups.map(g => {
    const groupArchives = charArchives.filter(a => a.groupId === g.id);
    const groupFloors = groupArchives.reduce((sum, a) => sum + (Array.isArray(a.messages) ? a.messages.length : 0), 0);
    const isCollapsed = collapsedArchiveGroupIds.has(g.id);
    const caret = isCollapsed ? '▸' : '▾';

    return `
      <div class="group-section ${g.isDefault ? 'default-group' : 'custom-group'} ${isCollapsed ? 'collapsed' : ''}" data-grp-id="${escapeHtml(g.id)}">
        <div class="group-section-head" data-toggle-grp="${escapeHtml(g.id)}" data-is-default="${g.isDefault ? '1' : '0'}">
          <div class="group-section-title">
            <span>${caret}</span>
            <span>${escapeHtml(g.name)}</span>
            <span style="color:var(--text-muted); font-weight:400;">(${groupArchives.length} 篇 · 共 ${groupFloors} 楼)</span>
          </div>
          ${!g.isDefault ? `
            <div style="display:flex; gap:2px;">
              <button type="button" class="icon-btn" data-rename-grp="${escapeHtml(g.id)}" title="重命名分组">改名</button>
              <button type="button" class="icon-btn" data-del-grp="${escapeHtml(g.id)}" title="删除分组（记录自动移回默认分组）" style="color:var(--danger);">删</button>
            </div>
          ` : ''}
        </div>
        <div class="group-section-body">
          ${groupArchives.length > 0
            ? groupArchives.map(a => renderArchiveCardHtml(a)).join('')
            : `<div class="group-empty-hint">该分组暂无记录</div>`
          }
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-toggle-grp]').forEach(head => {
    head.addEventListener('click', () => {
      const gid = head.dataset.toggleGrp;
      if (collapsedArchiveGroupIds.has(gid)) {
        collapsedArchiveGroupIds.delete(gid);
      } else {
        collapsedArchiveGroupIds.add(gid);
      }
      renderArchiveList();
    });
  });

  container.querySelectorAll('[data-rename-grp]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const g = charObj.groups.find(x => x.id === btn.dataset.renameGrp);
      if (g) openRenameCharGroupModal(charObj, g);
    });
  });

  container.querySelectorAll('[data-del-grp]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const g = charObj.groups.find(x => x.id === btn.dataset.delGrp);
      if (!g) return;
      openDangerConfirmModal({
        title: '确认删除归档分组？',
        message: `确认删除角色「${charObj.name}」下的分组「${g.name}」吗？该分组下的记录会自动保留并移回「${DEFAULT_GROUP_NAME}」。`,
        confirmLabel: '确认删除分组',
        onConfirm: async () => {
          deleteCharacterGroup(state, charObj.id, g.id);
          await saveVaultState(state);
          renderArchiveList();
          showToast(`已删除分组「${g.name}」，其下记录已移回默认分组`);
        },
      });
    });
  });

  bindArchiveCardEvents(container);
}

/* -------------------- Reader & Shadow DOM Floor Stream -------------------- */
function populateReaderCssDropdown(activeThemeId) {
  const sel = $('reader-css-select');
  sel.innerHTML = state.cssThemes.map(t => (
    `<option value="${escapeHtml(t.id)}" ${t.id === activeThemeId ? 'selected' : ''}>${escapeHtml(t.name)}</option>`
  )).join('');
}

function renderReader() {
  const archive = getCurrentArchive();
  const stream = $('reader-stream');
  const surfaceBtn = $('btn-toggle-surface');
  const viewModeBtn = $('btn-toggle-viewmode');
  const frontendCardsBtn = $('btn-toggle-frontend-cards');
  const frontendCardsOn = state.settings.frontendCardRenderEnabled !== false;
  const cotFoldBtn = $('btn-toggle-cot-fold');
  const cotFoldOn = state.settings.cotFoldEnabled !== false;

  surfaceBtn.classList.toggle('on', state.settings.surfaceEnabled);
  surfaceBtn.textContent = `表面: ${state.settings.surfaceEnabled ? '开' : '关'}`;
  viewModeBtn.textContent = `视图: ${state.settings.viewMode === 'novel' ? '小说' : '楼层'}`;
  if (frontendCardsBtn) {
    frontendCardsBtn.classList.toggle('on', frontendCardsOn);
    frontendCardsBtn.textContent = `前端卡片渲染: ${frontendCardsOn ? '开' : '关'}`;
  }
  if (cotFoldBtn) {
    cotFoldBtn.classList.toggle('on', cotFoldOn);
    cotFoldBtn.textContent = `自动收纳思维链: ${cotFoldOn ? '开' : '关'}`;
  }
  stream.classList.toggle('novel-mode', state.settings.viewMode === 'novel');
  syncOpsDrawerUi();

  if (!archive) {
    $('reader-doc-title').textContent = '尚未选择记录';
    $('reader-doc-subtitle').textContent = '从左侧选择角色与记录，或导入酒馆聊天文件';
    $('reader-pipeline-badges').innerHTML = '';
    stream.innerHTML = `
      <div class="empty-state">
        <h3>选择或导入一篇酒馆聊天记录</h3>
        <p>支持角色 > 分组 > 记录三级管理、全局与角色局部正则分组，以及 Shadow DOM 隔离 CSS 美化。</p>
      </div>
    `;
    syncFloorJumperUi(0);
    return;
  }

  const msgs = archive.messages || [];
  const totalChars = msgs.reduce((acc, m) => acc + (m.mes ? m.mes.length : 0), 0);
  const charObj = getCharacterById(archive.characterId);
  const groupName = getCharacterGroupName(charObj, archive.groupId);
  $('reader-doc-title').textContent = archive.title;
  $('reader-doc-subtitle').textContent = `${charObj?.name || archive.charName || '角色'} / ${groupName} · {{user}}: ${archive.userName || 'User'} · ${msgs.length} 楼 / ${totalChars.toLocaleString()} 字`;

  const allRules = getRunnableRulesForArchive(archive);
  const charLocalRules = getCharacterLocalRules(archive.characterId);
  const activeSurfaceCount = allRules.filter(r => r.enabled && r.mode === 'surface' && !isPromptOnlyRule(r)).length;
  const activeDirectCount = allRules.filter(r => r.enabled && r.mode === 'direct' && !isPromptOnlyRule(r)).length;
  const activeCharLocalCount = charLocalRules.filter(r => r.enabled && !isPromptOnlyRule(r) && isRuleGroupEnabled(state, r)).length;

  $('reader-pipeline-badges').innerHTML = `
    <span class="badge ${state.settings.surfaceEnabled ? 'badge-surface' : ''}">
      表面处理: ${state.settings.surfaceEnabled ? `生效中 (${activeSurfaceCount} 条)` : '已暂停（显示原稿）'}
    </span>
    <span class="badge badge-direct">直接处理: ${activeDirectCount} 条</span>
    <span class="badge">角色局部正则: ${activeCharLocalCount}/${charLocalRules.length} 条</span>
  `;

  const { themeId, globalCss, archiveCss } = getCssForArchive(archive);
  populateReaderCssDropdown(themeId);

  if (msgs.length === 0) {
    stream.innerHTML = `<div class="empty-state"><h3>这篇归档还没有楼层</h3><p>点击右上角「+ 楼层」添加正文内容。</p></div>`;
    inPageMatchMarks = [];
    inPageActiveIdx = -1;
    updateInPageCountUi();
    syncFloorJumperUi(0);
    return;
  }

  const activeHighlight = inPageSearchOpen ? inPageSearchQuery.trim() : '';
  if (activeHighlight && renderedFloorLimit < msgs.length) {
    renderedFloorLimit = msgs.length;
  }

  const visibleFloors = msgs.slice(0, renderedFloorLimit);
  stream.innerHTML = '';
  inPageMatchMarks = [];

  const macroCtx = {
    userName: archive.userName || 'User',
    charName: archive.charName || 'Character',
    lastMessageId: Math.max(0, msgs.length - 1),
  };

  const formatFloorTimestamp = (raw) => {
    if (raw === null || raw === undefined) return '';
    const str = String(raw).trim();
    if (!str) return '';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(str)) return str;
    const d = new Date(str);
    if (Number.isNaN(d.getTime())) return str;
    const yy = String(d.getFullYear()).slice(-2);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${yy}-${mm}-${dd} ${hh}:${min}`;
  };

  visibleFloors.forEach((floor, idx) => {
    const card = document.createElement('div');
    card.className = `floor-card ${floor.is_user ? 'is-user' : 'is-ai'}`;
    card.dataset.floorIdx = String(idx);

    const swipes = Array.isArray(floor.swipes) && floor.swipes.length > 0 ? floor.swipes : [floor.mes || ''];
    const swipeIdx = Math.min(Math.max(0, floor.swipe_id || 0), swipes.length - 1);
    const rawFloorText = swipes[swipeIdx] ?? floor.mes ?? '';

    const speakerName = floor.name || (floor.is_user ? macroCtx.userName : macroCtx.charName);
    const formattedDate = formatFloorTimestamp(floor.send_date);

    const swipeHtml = swipes.length > 1
      ? `<span class="swipe-nav">
           <button type="button" class="icon-btn" data-act="prev-swipe" title="上一分支" aria-label="上一分支">‹</button>
           <span class="swipe-jump-trigger" data-act="jump-swipe" role="button" tabindex="0" title="点击输入数字跳转滑动页" aria-label="当前第 ${swipeIdx + 1} 页，共 ${swipes.length} 页，点击跳转">${swipeIdx + 1}/${swipes.length}</span>
           <button type="button" class="icon-btn" data-act="next-swipe" title="下一分支" aria-label="下一分支">›</button>
         </span>`
      : '';

    card.innerHTML = `
      <div class="floor-header">
        <div class="floor-author">
          <div class="floor-author-row">
            <span class="floor-num">#${idx + 1}</span>
            <span class="floor-speaker">${escapeHtml(speakerName)}</span>
          </div>
          ${formattedDate ? `<span class="floor-time">${escapeHtml(formattedDate)}</span>` : ''}
        </div>
        <div class="floor-controls">
          ${swipeHtml}
          <button type="button" class="icon-btn floor-action-btn floor-copy-btn" data-act="copy-floor" title="复制本楼正文（自动忽略前端卡片与折叠源码）" aria-label="复制本楼正文">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
            </svg>
          </button>
          <button type="button" class="icon-btn floor-action-btn floor-edit-btn" data-act="view-raw" title="查看/编辑本楼原始文本" aria-label="查看或编辑本楼原始文本">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
            </svg>
          </button>
          <button type="button" class="icon-btn floor-action-btn floor-del-btn" data-act="del-floor" title="删除本楼" aria-label="删除本楼">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
              <path d="M10 11v6"></path>
              <path d="M14 11v6"></path>
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
            </svg>
          </button>
        </div>
      </div>
      <div class="floor-shadow-host"></div>
    `;

    const floorMacroCtx = {
      ...macroCtx,
      floorIdx: idx,
    };

    // Process through surface regex pipeline if enabled
    const textForRender = state.settings.surfaceEnabled
      ? applyRegexPipeline(rawFloorText, allRules, {
          mode: 'surface',
          isUser: Boolean(floor.is_user),
          macroCtx: floorMacroCtx,
        })
      : rawFloorText;

    const { html, extractedStyles, trackACards, staticShadowCards } = renderFloorMarkup(textForRender, floorMacroCtx, {
      cotEnabled: cotFoldOn,
      cotRules: state.settings.cotRules || [],
      nativeReasoning: resolveNativeFloorReasoning(floor, swipeIdx),
    });
    const hostEl = card.querySelector('.floor-shadow-host');
    const activeFloorVars = resolveActiveFloorVariables(floor, archive.chat_variables || null);
    const marks = mountShadowFloor(hostEl, {
      html,
      extractedStyles,
      trackACards,
      staticShadowCards,
      globalCss,
      archiveCss,
      highlightQuery: activeHighlight,
      dialogueColorEnabled: Boolean(getReaderStyle().dialogueColorEnabled),
      frontendCardRenderEnabled: frontendCardsOn,
      cardContext: {
        userName: macroCtx.userName,
        charName: macroCtx.charName,
        floorIdx: idx,
        totalFloors: msgs.length,
        swipeId: swipeIdx,
        swipeVariables: Array.isArray(floor.swipe_variables) ? floor.swipe_variables : null,
        floorVariables: activeFloorVars,
        chatVariables: archive.chat_variables || null,
        floorMessage: rawFloorText,
        floorIsUser: Boolean(floor.is_user),
      },
    });
    if (Array.isArray(marks) && marks.length > 0) {
      inPageMatchMarks.push(...marks);
    }

    const applySwipeIndex = async (targetIdx) => {
      const clampedIdx = Math.min(Math.max(0, targetIdx), swipes.length - 1);
      floor.swipe_id = clampedIdx;
      floor.mes = swipes[clampedIdx];
      if (Array.isArray(floor.swipe_variables)) {
        const nextVars = floor.swipe_variables[clampedIdx];
        if (nextVars && typeof nextVars === 'object' && !Array.isArray(nextVars) && Object.keys(nextVars).length > 0) {
          floor.variables = JSON.parse(JSON.stringify(nextVars));
        } else {
          delete floor.variables;
        }
      }
      archive.updatedAt = Date.now();
      await saveVaultState(state);
      renderReader();
    };

    // Wire floor controls
    card.querySelectorAll('[data-act]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const act = btn.dataset.act;
        if (act === 'prev-swipe' || act === 'next-swipe') {
          const delta = act === 'prev-swipe' ? -1 : 1;
          const nextIdx = (swipeIdx + delta + swipes.length) % swipes.length;
          await applySwipeIndex(nextIdx);
        } else if (act === 'jump-swipe') {
          if (btn.parentElement && btn.parentElement.querySelector('.swipe-jump-input')) return;
          const input = document.createElement('input');
          input.type = 'number';
          input.inputMode = 'numeric';
          input.min = '1';
          input.max = String(swipes.length);
          input.value = String(swipeIdx + 1);
          input.className = 'swipe-jump-input';
          input.setAttribute('aria-label', `输入要跳转的滑动页码 1-${swipes.length}`);
          const digits = Math.max(2, String(swipes.length).length);
          input.style.width = `${Math.min(58, digits * 11 + 16)}px`;

          let settled = false;
          const restore = () => {
            if (input.parentNode) input.parentNode.replaceChild(btn, input);
          };
          const commit = async () => {
            if (settled) return;
            settled = true;
            const rawVal = input.value.trim();
            if (!rawVal || !/^-?\d+$/.test(rawVal)) {
              restore();
              return;
            }
            const parsed = parseInt(rawVal, 10);
            if (!Number.isFinite(parsed)) {
              restore();
              return;
            }
            const clampedPage = Math.min(Math.max(1, parsed), swipes.length);
            const targetIdx = clampedPage - 1;
            if (targetIdx === swipeIdx) {
              restore();
              return;
            }
            await applySwipeIndex(targetIdx);
          };

          input.addEventListener('click', (ev) => ev.stopPropagation());
          input.addEventListener('keydown', (ev) => {
            ev.stopPropagation();
            if (ev.key === 'Enter') {
              ev.preventDefault();
              commit();
            } else if (ev.key === 'Escape') {
              ev.preventDefault();
              settled = true;
              restore();
            }
          });
          input.addEventListener('blur', () => {
            commit();
          });

          btn.parentNode.replaceChild(input, btn);
          input.focus();
          try { input.select(); } catch (_) {}
        } else if (act === 'copy-floor') {
          await copyFloorByNumber(idx + 1);
        } else if (act === 'view-raw') {
          openEditFloorModal(archive, floor, idx);
        } else if (act === 'del-floor') {
          const deleteWholeFloor = async () => {
            archive.messages.splice(idx, 1);
            archive.updatedAt = Date.now();
            await saveVaultState(state);
            renderArchiveList();
            renderReader();
            showToast(`已删除第 #${idx + 1} 楼`);
          };

          if (swipes.length > 1) {
            const pageNum = swipeIdx + 1;
            const totalPages = swipes.length;
            openModal({
              title: `删除第 #${idx + 1} 楼`,
              bodyHtml: `
                <p class="modal-delete-copy">
                  当前位于第 <strong>${pageNum}/${totalPages}</strong> 页（共 ${totalPages} 个滑动），删除后无法恢复。
                </p>
              `,
              footerClassName: 'modal-footer-grid-2',
              footerButtons: [
                {
                  label: '仅删当前页',
                  className: 'btn-swipe-del-soft',
                  onClick: async () => {
                    closeModal();
                    const res = deleteFloorSwipeAt(floor, swipeIdx);
                    if (!res) return;
                    archive.updatedAt = Date.now();
                    await saveVaultState(state);
                    renderArchiveList();
                    renderReader();
                    showToast(`已删除第 #${idx + 1} 楼的第 ${pageNum}/${totalPages} 页滑动`);
                  },
                },
                {
                  label: '删除整层楼',
                  className: 'btn-danger-solid',
                  onClick: async () => {
                    closeModal();
                    await deleteWholeFloor();
                  },
                },
              ],
            });
          } else {
            openModal({
              title: `删除第 #${idx + 1} 楼`,
              bodyHtml: `
                <p class="modal-delete-copy">
                  确定删除该楼层？删除后无法恢复。
                </p>
              `,
              footerClassName: 'modal-footer-single',
              footerButtons: [
                {
                  label: '删除整层楼',
                  className: 'btn-danger-solid',
                  onClick: async () => {
                    closeModal();
                    await deleteWholeFloor();
                  },
                },
              ],
            });
          }
        }
      });
    });

    stream.appendChild(card);
  });

  if (msgs.length > renderedFloorLimit) {
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn';
    moreBtn.style.margin = '12px auto';
    moreBtn.textContent = `继续加载剩余楼层（当前已显示 ${renderedFloorLimit} / ${msgs.length} 楼）`;
    moreBtn.addEventListener('click', () => {
      renderedFloorLimit += 80;
      renderReader();
    });
    stream.appendChild(moreBtn);
  }

  if (activeHighlight) {
    if (inPageMatchMarks.length > 0) {
      inPageActiveIdx = Math.min(Math.max(0, inPageActiveIdx), inPageMatchMarks.length - 1);
      activateInPageMatch(inPageActiveIdx, { scroll: false });
    } else {
      inPageActiveIdx = -1;
      updateInPageCountUi();
    }
  } else {
    inPageActiveIdx = -1;
    updateInPageCountUi();
  }

  syncFloorJumperUi(msgs.length);
}

/* -------------------- Feature 1: Reader Quick Active Regex Panel (Grouped + Whole-Group Toggle) -------------------- */
function buildQuickRegexCardHtml(r, { charName, scopeLabel, editingRuleId }) {
  const isChar = r.bindType === 'character';
  const isSurface = r.mode !== 'direct';
  const isEditing = editingRuleId === r.id;

  const editFormHtml = isEditing ? `
    <div class="quick-rx-edit-box">
      <div class="grid-2">
        <div class="form-group" style="margin-bottom:0;">
          <label class="form-label">规则名称</label>
          <input type="text" id="qrx-name" class="input-field" value="${escapeHtml(r.name)}" />
        </div>
        <div class="form-group" style="margin-bottom:0;">
          <label class="form-label">处理方式 / 作用对象</label>
          <div style="display:flex; gap:6px;">
            <select id="qrx-mode" class="select-field">
              <option value="surface" ${isSurface ? 'selected' : ''}>表面处理</option>
              <option value="direct" ${!isSurface ? 'selected' : ''}>直接处理</option>
            </select>
            <select id="qrx-scope" class="select-field">
              <option value="ai" ${r.scope === 'ai' ? 'selected' : ''}>仅 AI</option>
              <option value="user" ${r.scope === 'user' ? 'selected' : ''}>仅用户</option>
              <option value="all" ${r.scope === 'all' ? 'selected' : ''}>全部</option>
            </select>
          </div>
        </div>
      </div>
      <div class="form-group" style="margin-bottom:0;">
        <label class="form-label">查找正则</label>
        <input type="text" id="qrx-find" class="input-field" style="font-family:var(--font-mono);" value="${escapeHtml(r.findRegex)}" />
      </div>
      <div class="form-group" style="margin-bottom:0;">
        <label class="form-label">替换为</label>
        <textarea id="qrx-replace" class="textarea-field code-editor" rows="3">${escapeHtml(r.replaceString)}</textarea>
      </div>
      <div style="display:flex; justify-content:flex-end; gap:6px;">
        <button type="button" class="btn btn-sm" id="qrx-cancel-edit">取消</button>
        <button type="button" class="btn btn-sm btn-primary" id="qrx-save-edit" data-save-id="${escapeHtml(r.id)}">保存并刷新阅读</button>
      </div>
    </div>
  ` : '';

  const promptOnlyBadge = isPromptOnlyRule(r)
    ? `<span class="badge badge-prompt-only" title="酒馆仅提示词（promptOnly）规则，离线阅读渲染时自动硬跳过">仅提示词·阅读跳过</span>`
    : '';
  const originBadge = buildRegexOriginBadgeHtml(r);

  return `
    <div class="quick-rx-card ${r.enabled ? '' : 'disabled'}">
      <div class="quick-rx-top">
        <div class="quick-rx-info">
          <div class="rule-title-row" style="margin-bottom:3px;">
            <span class="rule-name">${escapeHtml(r.name)}</span>
            <span class="badge ${isSurface ? 'badge-surface' : 'badge-direct'}">${isSurface ? '表面' : '直接'}</span>
            <span class="badge">${scopeLabel[r.scope] || '全部'}</span>
            ${originBadge}
            ${promptOnlyBadge}
          </div>
          <code class="rule-pattern-preview">${escapeHtml(r.findRegex)}</code>
        </div>
        <div class="quick-rx-actions">
          <button type="button" class="btn btn-sm" data-qrx-edit="${escapeHtml(r.id)}">${isEditing ? '收起' : '编辑'}</button>
          <button type="button" class="btn btn-sm ${r.enabled ? 'btn-toggle on' : ''}" data-qrx-toggle="${escapeHtml(r.id)}">${r.enabled ? '开' : '关'}</button>
        </div>
      </div>
      ${editFormHtml}
    </div>
  `;
}

function openQuickActiveRegexModal(editingRuleId = null) {
  const archive = getCurrentArchive();
  if (!archive) {
    showToast('请先打开一篇记录');
    return;
  }

  const charObj = getCharacterById(archive.characterId);
  const effectiveRules = getEffectiveRulesForArchive(archive);
  const scopeLabel = { all: '全部楼层', ai: '仅 AI', user: '仅用户' };

  // Build grouped sections matching Regex Studio (Character Local groups + ungrouped, then Global groups + ungrouped)
  const sections = [];

  const appendScopeSections = (bindType, characterId, badgeText, isCharScope) => {
    const scopeRules = effectiveRules.filter(r =>
      isCharScope
        ? (r.bindType === 'character' && r.characterId === characterId)
        : (r.bindType !== 'character')
    );
    if (scopeRules.length === 0) return;

    const groups = getScopedRegexGroups(bindType, characterId);
    const validGroupIds = new Set(groups.map(g => g.id));

    for (const g of groups) {
      const gRules = scopeRules.filter(r => r.groupId === g.id);
      if (gRules.length === 0) continue;
      sections.push({
        key: `qgrp_${g.id}`,
        groupId: g.id,
        bindType,
        characterId,
        isUngrouped: false,
        groupEnabled: g.enabled !== false,
        title: g.name,
        badgeText,
        isCharScope,
        rules: gRules,
      });
    }

    const ungrouped = scopeRules.filter(r => !r.groupId || !validGroupIds.has(r.groupId));
    if (ungrouped.length > 0) {
      sections.push({
        key: `qgrp_ungrouped_${bindType}_${characterId || 'global'}`,
        groupId: null,
        bindType,
        characterId,
        isUngrouped: true,
        groupEnabled: isUngroupedRegexEnabled(state, bindType, characterId),
        title: '未分组',
        badgeText,
        isCharScope,
        rules: ungrouped,
      });
    }
  };

  if (archive.characterId) {
    appendScopeSections('character', archive.characterId, `角色局部 · ${charObj?.name || ''}`, true);
  }
  appendScopeSections('global', null, '全局正则', false);

  const groupedHtml = sections.length === 0
    ? `<div class="empty-state" style="padding:20px;"><p>当前记录暂无任何全局或角色局部正则。</p></div>`
    : sections.map(sec => {
        const isCollapsed = collapsedQuickRegexGroupIds.has(sec.key);
        const enabledCount = sec.rules.filter(r => r.enabled).length;
        const groupOn = sec.groupEnabled !== false;
        const countLabel = groupOn
          ? `(已开 ${enabledCount}/${sec.rules.length})`
          : `(保留 ${enabledCount}/${sec.rules.length} 条原状态)`;

        return `
          <div class="regex-group-block ${isCollapsed ? 'collapsed' : ''} ${groupOn ? '' : 'group-disabled'}" style="margin-bottom:10px;">
            <div class="regex-group-head" data-qrx-grp-collapse="${escapeHtml(sec.key)}">
              <div class="group-section-title" style="flex-wrap:wrap;">
                <span>${isCollapsed ? '▸' : '▾'}</span>
                <span>${escapeHtml(sec.title)}</span>
                <span class="badge" style="${sec.isCharScope ? 'color:var(--accent); border-color:rgba(192,123,90,0.4);' : ''}">
                  ${escapeHtml(sec.badgeText)}
                </span>
                ${groupOn ? '' : '<span class="regex-group-off-tag">总闸已关</span>'}
                <span style="color:var(--text-muted); font-weight:400;">${countLabel}</span>
              </div>
              <div class="regex-group-head-actions">
                <button
                  type="button"
                  class="btn btn-sm ${groupOn ? 'btn-toggle on' : ''}"
                  ${sec.isUngrouped
                    ? `data-qrx-ungrouped-master="1" data-qrx-bind="${escapeHtml(sec.bindType)}" data-qrx-char="${escapeHtml(sec.characterId || '')}"`
                    : `data-qrx-grp-master="${escapeHtml(sec.groupId)}"`}
                  data-qrx-grp-title="${escapeHtml(sec.title)}"
                  title="非破坏性整组总闸：关闭时保留组内每条正则各自的开关状态，重新开启后按原状态恢复"
                >总闸: ${groupOn ? '开' : '关'}</button>
              </div>
            </div>
            <div class="regex-group-body" style="padding:8px;">
              ${sec.rules.map(r => buildQuickRegexCardHtml(r, { charName: charObj?.name || '', scopeLabel, editingRuleId })).join('')}
            </div>
          </div>
        `;
      }).join('');

  openModal({
    title: `当前记录生效正则（共 ${effectiveRules.length} 条）`,
    bodyHtml: `
      <p style="margin:0 0 10px; font-size:12.5px; color:var(--text-secondary);">
        按分组归类展示；分组<strong>总闸</strong>为非破坏性开关（关闭时保留每条正则原勾选状态，重开即恢复），修改后<strong>立即刷新阅读渲染</strong>。
      </p>
      <div>${groupedHtml}</div>
    `,
    footerButtons: [
      {
        label: '前往完整正则工坊',
        onClick: () => {
          closeModal();
          switchMainView('view-regex');
        },
      },
      { label: '完成', className: 'btn-primary', onClick: closeModal },
    ],
  });

  const body = $('modal-body');

  body.querySelectorAll('[data-qrx-grp-collapse]').forEach(head => {
    head.addEventListener('click', () => {
      const k = head.dataset.qrxGrpCollapse;
      if (collapsedQuickRegexGroupIds.has(k)) collapsedQuickRegexGroupIds.delete(k);
      else collapsedQuickRegexGroupIds.add(k);
      openQuickActiveRegexModal(editingRuleId);
    });
  });

  body.querySelectorAll('[data-qrx-grp-master]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const gid = btn.dataset.qrxGrpMaster;
      const gTitle = btn.dataset.qrxGrpTitle || '分组';
      const nowOn = toggleRegexGroupEnabled(state, gid);
      if (nowOn === null) return;
      await saveVaultState(state);
      renderReader();
      openQuickActiveRegexModal(editingRuleId);
      showToast(nowOn
        ? `已开启「${gTitle}」总闸（已按各条正则原状态恢复生效）`
        : `已关闭「${gTitle}」总闸（已保留组内各条正则原开关状态）`);
    });
  });

  body.querySelectorAll('[data-qrx-ungrouped-master]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const bType = btn.dataset.qrxBind || 'global';
      const cId = btn.dataset.qrxChar || null;
      const nowOn = toggleUngroupedRegexEnabled(state, bType, cId);
      await saveVaultState(state);
      renderReader();
      openQuickActiveRegexModal(editingRuleId);
      showToast(nowOn
        ? '已开启「未分组」总闸（已按各条正则原状态恢复生效）'
        : '已关闭「未分组」总闸（已保留组内各条正则原开关状态）');
    });
  });

  body.querySelectorAll('[data-qrx-toggle]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const rule = state.regexRules.find(x => x.id === btn.dataset.qrxToggle);
      if (!rule) return;
      rule.enabled = !rule.enabled;
      await saveVaultState(state);
      renderReader();
      openQuickActiveRegexModal(editingRuleId);
    });
  });

  body.querySelectorAll('[data-qrx-edit]').forEach(btn => {
    btn.addEventListener('click', () => {
      const rid = btn.dataset.qrxEdit;
      openQuickActiveRegexModal(editingRuleId === rid ? null : rid);
    });
  });

  const cancelBtn = $('qrx-cancel-edit');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => openQuickActiveRegexModal(null));
  }

  const saveBtn = $('qrx-save-edit');
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const rule = state.regexRules.find(x => x.id === saveBtn.dataset.saveId);
      if (!rule) return;
      const findVal = $('qrx-find').value.trim();
      if (!findVal) {
        showToast('查找正则不能为空');
        return;
      }
      rule.name = $('qrx-name').value.trim() || rule.name;
      rule.mode = $('qrx-mode').value;
      rule.scope = $('qrx-scope').value;
      rule.placement = rule.scope === 'user' ? [1] : rule.scope === 'ai' ? [2] : [1, 2];
      rule.findRegex = findVal;
      rule.replaceString = $('qrx-replace').value;
      await saveVaultState(state);
      renderReader();
      openQuickActiveRegexModal(null);
      showToast('正则已保存并实时刷新阅读渲染');
    });
  }
}

/* -------------------- Feature 2: Collapsible Floor Jumper + In-Floor Progress Bar (0%-100%) -------------------- */
function getFloorScrollBounds(floorOneBased) {
  const scrollBox = $('reader-scroll-container');
  const card = $('reader-stream')?.querySelector(`.floor-card[data-floor-idx="${floorOneBased - 1}"]`);
  if (!scrollBox || !card) return null;

  const boxRect = scrollBox.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const cardTopInScroll = scrollBox.scrollTop + (cardRect.top - boxRect.top);
  const cardHeight = card.offsetHeight;
  const viewH = scrollBox.clientHeight;
  const maxContainerScroll = Math.max(0, scrollBox.scrollHeight - viewH);

  const startTop = Math.min(maxContainerScroll, Math.max(0, cardTopInScroll - 12));
  const rawSpan = cardHeight > viewH ? (cardHeight - viewH + 24) : Math.max(1, cardHeight);
  const endTop = Math.min(maxContainerScroll, startTop + rawSpan);
  const span = Math.max(0, endTop - startTop);

  return { scrollBox, startTop, endTop, span };
}

function updateDragBadgeUi(pct) {
  const clamped = Math.min(100, Math.max(0, Number(pct) || 0));
  const badge = $('floor-jumper-drag-badge');
  if (badge) {
    badge.textContent = `${Math.round(clamped)}%`;
    badge.style.left = `${clamped}%`;
  }
}

function syncFloorJumperUi(totalFloors) {
  const widget = $('floor-jumper-widget');
  if (!widget) return;
  if (!totalFloors || totalFloors < 1) {
    widget.style.display = 'none';
    return;
  }
  widget.style.display = 'flex';
  widget.classList.toggle('expanded', jumperExpanded);

  currentVisibleFloor = Math.min(Math.max(1, currentVisibleFloor), totalFloors);
  const pct = Math.min(100, Math.max(0, currentFloorProgress));

  const slider = $('floor-jumper-slider');
  if (slider && !isDraggingFloorSlider) {
    slider.value = String(Math.round(pct * 2) / 2);
  }
  updateDragBadgeUi(pct);

  $('floor-jumper-readout').textContent = `#${currentVisibleFloor} / ${totalFloors} · ${Math.round(pct)}%`;
  $('floor-jumper-fab-label').textContent = `#${currentVisibleFloor}/${totalFloors}`;
}

function scrollCurrentFloorByPercent(pct) {
  const archive = getCurrentArchive();
  if (!archive || !archive.messages || archive.messages.length === 0) return;
  const clamped = Math.min(100, Math.max(0, Number(pct) || 0));
  currentFloorProgress = clamped;

  const bounds = getFloorScrollBounds(currentVisibleFloor);
  if (bounds) {
    bounds.scrollBox.scrollTop = bounds.startTop + bounds.span * (clamped / 100);
  }
  updateDragBadgeUi(clamped);
  $('floor-jumper-readout').textContent = `#${currentVisibleFloor} / ${archive.messages.length} · ${Math.round(clamped)}%`;
}

function jumpToFloor(targetOneBased, { instant = false } = {}) {
  const archive = getCurrentArchive();
  if (!archive || !archive.messages || archive.messages.length === 0) return;

  const total = archive.messages.length;
  const clamped = Math.min(Math.max(1, Math.round(targetOneBased)), total);
  currentVisibleFloor = clamped;
  currentFloorProgress = 0;

  // Auto-expand lazy renderedFloorLimit if jumping past loaded chunk
  if (clamped > renderedFloorLimit) {
    renderedFloorLimit = Math.min(total, clamped + 25);
    renderReader();
  }

  const targetEl = $('reader-stream').querySelector(`[data-floor-idx="${clamped - 1}"]`);
  if (targetEl) {
    targetEl.scrollIntoView({ behavior: instant ? 'instant' : 'smooth', block: 'start' });
  }
  syncFloorJumperUi(total);
}

function detectVisibleFloorOnScroll() {
  if (isDraggingFloorSlider) return;
  const archive = getCurrentArchive();
  if (!archive || !archive.messages || archive.messages.length < 1) return;
  const scrollBox = $('reader-scroll-container');
  const boxTop = scrollBox.getBoundingClientRect().top + 28;
  const cards = $('reader-stream').querySelectorAll('.floor-card[data-floor-idx]');
  let bestFloor = 1;
  for (const card of cards) {
    const rect = card.getBoundingClientRect();
    if (rect.top <= boxTop) {
      bestFloor = Number(card.dataset.floorIdx) + 1;
    } else {
      break;
    }
  }
  currentVisibleFloor = bestFloor;

  const bounds = getFloorScrollBounds(bestFloor);
  if (bounds && bounds.span > 0) {
    currentFloorProgress = Math.min(100, Math.max(0, ((bounds.scrollBox.scrollTop - bounds.startTop) / bounds.span) * 100));
  } else {
    currentFloorProgress = 0;
  }
  syncFloorJumperUi(archive.messages.length);
}

/* -------------------- Feature 3: In-Page Text Search & Highlight (Instant Jump) -------------------- */
function updateInPageCountUi() {
  const el = $('inpage-search-count');
  if (!el) return;
  const total = inPageMatchMarks.length;
  const current = total > 0 && inPageActiveIdx >= 0 ? inPageActiveIdx + 1 : 0;
  el.textContent = `${current}/${total}`;
}

function activateInPageMatch(index, { scroll = true } = {}) {
  const total = inPageMatchMarks.length;
  if (total === 0) {
    inPageActiveIdx = -1;
    updateInPageCountUi();
    return;
  }
  inPageMatchMarks.forEach(m => m.classList.remove('active'));
  inPageActiveIdx = ((index % total) + total) % total;
  const activeMark = inPageMatchMarks[inPageActiveIdx];
  if (activeMark) {
    activeMark.classList.add('active');
    // Auto-open folded <details> (e.g. CoT) if the match lives inside one
    let parent = activeMark.parentElement;
    while (parent) {
      if (parent.tagName === 'DETAILS') parent.open = true;
      parent = parent.parentElement;
    }
    if (scroll) {
      activeMark.scrollIntoView({ behavior: 'instant', block: 'center' });
    }
  }
  updateInPageCountUi();
}

function openInPageSearch() {
  inPageSearchOpen = true;
  $('inpage-search-bar').style.display = 'flex';
  const input = $('inpage-search-input');
  input.value = inPageSearchQuery;
  input.focus();
  input.select();
  if (inPageSearchQuery.trim()) {
    renderReader();
    if (inPageMatchMarks.length > 0) activateInPageMatch(0, { scroll: true });
  }
}

function closeInPageSearch() {
  inPageSearchOpen = false;
  inPageSearchQuery = '';
  inPageMatchMarks = [];
  inPageActiveIdx = -1;
  $('inpage-search-bar').style.display = 'none';
  $('inpage-search-input').value = '';
  updateInPageCountUi();
  renderReader();
}

/* -------------------- Direct Regex Permanent Execution -------------------- */
function runDirectRegexOnArchive(archive, { silent = false } = {}) {
  const allRules = getRunnableRulesForArchive(archive);
  const directRules = allRules.filter(r => r.enabled && r.mode === 'direct');
  if (directRules.length === 0) {
    if (!silent) showToast('当前没有已启用的【直接处理】正则规则，请先在正则页启用或创建');
    return 0;
  }

  const macroCtx = {
    userName: archive.userName || 'User',
    charName: archive.charName || 'Character',
  };

  let changedFloors = 0;
  for (const floor of archive.messages || []) {
    let floorModified = false;
    if (Array.isArray(floor.swipes) && floor.swipes.length > 0) {
      floor.swipes = floor.swipes.map(sw => {
        const after = applyRegexPipeline(sw, directRules, {
          mode: 'direct',
          isUser: Boolean(floor.is_user),
          macroCtx,
        });
        if (after !== sw) floorModified = true;
        return after;
      });
      const idx = Math.min(Math.max(0, floor.swipe_id || 0), floor.swipes.length - 1);
      floor.mes = floor.swipes[idx];
    } else {
      const after = applyRegexPipeline(floor.mes || '', directRules, {
        mode: 'direct',
        isUser: Boolean(floor.is_user),
        macroCtx,
      });
      if (after !== floor.mes) {
        floor.mes = after;
        floor.swipes = [after];
        floorModified = true;
      }
    }
    if (floorModified) changedFloors++;
  }

  if (changedFloors > 0) {
    archive.updatedAt = Date.now();
  }
  return changedFloors;
}

/* -------------------- Modals: Edit Floor, New Archive, Doc Settings -------------------- */
function openEditFloorModal(archive, floor, idx) {
  const swipes = Array.isArray(floor.swipes) && floor.swipes.length > 0 ? floor.swipes : [floor.mes || ''];
  const swipeIdx = Math.min(Math.max(0, floor.swipe_id || 0), swipes.length - 1);

  openModal({
    title: `编辑第 #${idx + 1} 楼原始文本 (Raw Text)`,
    bodyHtml: `
      <div class="grid-2">
        <div class="form-group">
          <label class="form-label">发言人名称</label>
          <input type="text" id="m-floor-speaker" class="input-field" value="${escapeHtml(floor.name || '')}" />
        </div>
        <div class="form-group">
          <label class="form-label">身份类型（影响正则作用范围）</label>
          <select id="m-floor-role" class="select-field">
            <option value="ai" ${!floor.is_user ? 'selected' : ''}>AI / 角色回复</option>
            <option value="user" ${floor.is_user ? 'selected' : ''}>用户消息 ({{user}})</option>
          </select>
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">底层储存原文（不受表面正则破坏）</label>
        <textarea id="m-floor-raw" class="textarea-field code-editor" rows="12">${escapeHtml(swipes[swipeIdx] || '')}</textarea>
      </div>
    `,
    footerButtons: [
      { label: '取消', onClick: closeModal },
      {
        label: '保存修改',
        className: 'btn-primary',
        onClick: async () => {
          const newText = $('m-floor-raw').value;
          floor.name = $('m-floor-speaker').value.trim() || floor.name;
          floor.is_user = $('m-floor-role').value === 'user';
          swipes[swipeIdx] = newText;
          floor.swipes = swipes;
          floor.mes = newText;
          archive.updatedAt = Date.now();
          await saveVaultState(state);
          closeModal();
          renderArchiveList();
          renderReader();
          showToast('已保存楼层原文');
        },
      },
    ],
  });
}

function openNewCharGroupModal(character) {
  if (!character) return;
  openModal({
    title: `在「${character.name}」下新建分组`,
    bodyHtml: `
      <div class="form-group">
        <label class="form-label">分组名称</label>
        <input type="text" id="m-grp-name" class="input-field" placeholder="例如：主线剧情、番外支线、高光切片" />
      </div>
    `,
    footerButtons: [
      { label: '取消', onClick: closeModal },
      {
        label: '创建分组',
        className: 'btn-primary',
        onClick: async () => {
          const name = $('m-grp-name').value.trim();
          if (!name || name === DEFAULT_GROUP_NAME) {
            showToast('请输入有效的自定义分组名称');
            return;
          }
          const created = createCharacterGroup(character, name);
          if (created) collapsedArchiveGroupIds.delete(created.id);
          await saveVaultState(state);
          closeModal();
          renderArchiveList();
          showToast(`已创建分组「${name}」`);
        },
      },
    ],
  });
}

function openRenameCharGroupModal(character, group) {
  openModal({
    title: '重命名分组',
    bodyHtml: `
      <div class="form-group">
        <label class="form-label">新分组名称</label>
        <input type="text" id="m-grp-rename" class="input-field" value="${escapeHtml(group.name)}" />
      </div>
    `,
    footerButtons: [
      { label: '取消', onClick: closeModal },
      {
        label: '保存名称',
        className: 'btn-primary',
        onClick: async () => {
          const name = $('m-grp-rename').value.trim();
          if (!name || name === DEFAULT_GROUP_NAME) {
            showToast('分组名称无效');
            return;
          }
          renameCharacterGroup(character, group.id, name);
          await saveVaultState(state);
          closeModal();
          renderArchiveList();
          renderReader();
          showToast('分组已重命名');
        },
      },
    ],
  });
}

function openNewArchiveModal() {
  const activeChar = selectedCharacterId ? getCharacterById(selectedCharacterId) : null;
  const charDatalist = (state.characters || [])
    .map(c => `<option value="${escapeHtml(c.name)}"></option>`)
    .join('');
  const suggestedTitle = `${activeChar?.name || '新建归档'} · ${new Date().toLocaleDateString('zh-CN')}`;

  openModal({
    title: '新建归档记录',
    bodyHtml: `
      <div class="form-group">
        <label class="form-label">记录标题（留空则自动使用建议名称）</label>
        <input type="text" id="m-new-title" class="input-field" value="" placeholder="${escapeHtml(suggestedTitle)}" />
      </div>
      <div class="grid-2">
        <div class="form-group">
          <label class="form-label">归属角色（自动匹配已有角色或新建）</label>
          <input type="text" id="m-new-char" class="input-field" list="m-char-datalist" value="${escapeHtml(activeChar?.name || '')}" placeholder="输入或选择角色名" />
          <datalist id="m-char-datalist">${charDatalist}</datalist>
        </div>
        <div class="form-group">
          <label class="form-label">归属分组（留空自动进入默认分组）</label>
          <input type="text" id="m-new-group" class="input-field" placeholder="默认分组" />
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">用户人设名 ({{user}})</label>
        <input type="text" id="m-new-user" class="input-field" value="${escapeHtml(state.settings.fallbackUserName || 'User')}" />
      </div>
      <div class="form-group">
        <label class="form-label">首楼初始文本（可选，也可直接粘贴整段文本）</label>
        <textarea id="m-new-content" class="textarea-field code-editor" rows="7" placeholder="粘贴文本或留空后续逐楼添加..."></textarea>
      </div>
    `,
    footerButtons: [
      { label: '取消', onClick: closeModal },
      {
        label: '创建归档',
        className: 'btn-primary',
        onClick: async () => {
          const charName = $('m-new-char').value.trim() || '未命名角色';
          const fallbackTitle = `${charName} · ${new Date().toLocaleDateString('zh-CN')}`;
          const title = $('m-new-title').value.trim() || fallbackTitle;
          const groupName = $('m-new-group').value.trim();
          const userName = $('m-new-user').value.trim() || 'User';
          const firstContent = $('m-new-content').value;

          const charObj = ensureCharacter(state, charName);
          const groupId = ensureCharacterGroup(charObj, groupName);

          const arch = {
            id: 'arch_' + Date.now(),
            characterId: charObj.id,
            groupId,
            title,
            charName: charObj.name,
            userName,
            cssThemeId: state.settings.defaultCssThemeId,
            customCss: '',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messages: firstContent.trim()
              ? [{
                  id: 'm_' + Date.now(),
                  name: charObj.name,
                  is_user: false,
                  send_date: new Date().toLocaleString('zh-CN'),
                  swipe_id: 0,
                  swipes: [firstContent],
                  mes: firstContent,
                }]
              : [],
          };
          state.archives.unshift(arch);
          selectedCharacterId = charObj.id;
          collapsedArchiveGroupIds.delete(groupId);
          currentArchiveId = arch.id;
          await saveVaultState(state);
          closeModal();
          renderArchiveList();
          renderReader();
          $('view-library').setAttribute('data-mobile-detail', 'true');
          showToast(`已归入「${charObj.name} / ${getCharacterGroupName(charObj, groupId)}」`);
        },
      },
    ],
  });
}

function openArchiveSettingsModal(archive) {
  if (!archive) return;
  const charOptionsHtml = (state.characters || []).map(c => (
    `<option value="${escapeHtml(c.id)}" ${c.id === archive.characterId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
  )).join('');

  const buildGroupOptionsHtml = (charId, activeGroupId) => {
    const ch = getCharacterById(charId);
    if (!ch) return `<option value="">${DEFAULT_GROUP_NAME}</option>`;
    return (ch.groups || []).map(g => (
      `<option value="${escapeHtml(g.id)}" ${g.id === activeGroupId ? 'selected' : ''}>${escapeHtml(g.name)}</option>`
    )).join('');
  };

  const localRxCount = getCharacterLocalRules(archive.characterId).length;

  openModal({
    title: '记录重命名、移动位置与专属设置',
    bodyHtml: `
      <div class="form-group">
        <label class="form-label">记录名称（留空保持当前名称）</label>
        <input type="text" id="m-doc-title" class="input-field" value="" placeholder="${escapeHtml(archive.title)}" />
      </div>
      <div class="grid-2">
        <div class="form-group">
          <label class="form-label">所属角色（可手动移动）</label>
          <select id="m-doc-char-select" class="select-field">${charOptionsHtml}</select>
        </div>
        <div class="form-group">
          <label class="form-label">所属分组（可手动移动）</label>
          <select id="m-doc-group-select" class="select-field">${buildGroupOptionsHtml(archive.characterId, archive.groupId)}</select>
        </div>
      </div>
      <div class="grid-2">
        <div class="form-group">
          <label class="form-label">角色宏 ({{char}})</label>
          <input type="text" id="m-doc-char" class="input-field" value="${escapeHtml(archive.charName || '')}" />
        </div>
        <div class="form-group">
          <label class="form-label">用户人设宏 ({{user}})</label>
          <input type="text" id="m-doc-user" class="input-field" value="${escapeHtml(archive.userName || '')}" />
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">本篇专属附加 CSS（仅作用于当前归档）</label>
        <textarea id="m-doc-css" class="textarea-field code-editor" rows="5" placeholder="/* 可粘贴该记录独有的 CSS 美化代码 */">${escapeHtml(archive.customCss || '')}</textarea>
      </div>
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; padding-top:6px; border-top:1px solid var(--border-subtle);">
        <button type="button" class="btn btn-sm" id="m-btn-manage-char-rx">管理该角色局部正则 (${localRxCount} 条)</button>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          <button type="button" class="btn btn-sm" id="m-btn-export-stbox">导出单篇 (.stbox.json)</button>
          <button type="button" class="btn btn-sm" id="m-btn-export-txt">导出纯文本 (.txt)</button>
          <button type="button" class="btn btn-sm btn-danger" id="m-btn-delete-doc">删除本篇归档</button>
        </div>
      </div>
    `,
    footerButtons: [
      { label: '取消', onClick: closeModal },
      {
        label: '保存修改',
        className: 'btn-primary',
        onClick: async () => {
          const targetCharId = $('m-doc-char-select').value;
          const targetGroupId = $('m-doc-group-select').value;
          archive.title = $('m-doc-title').value.trim() || archive.title;
          archive.charName = $('m-doc-char').value.trim() || archive.charName;
          archive.userName = $('m-doc-user').value.trim() || archive.userName;
          archive.customCss = $('m-doc-css').value;

          moveArchive(state, archive.id, targetCharId, targetGroupId);
          await saveVaultState(state);
          closeModal();
          if (selectedCharacterId && selectedCharacterId !== targetCharId) {
            selectedCharacterId = targetCharId;
          }
          collapsedArchiveGroupIds.delete(archive.groupId);
          renderArchiveList();
          renderReader();
          showToast('已保存记录名称与位置设置');
        },
      },
    ],
  });

  $('m-doc-char-select').addEventListener('change', (e) => {
    const newCharId = e.target.value;
    const ch = getCharacterById(newCharId);
    $('m-doc-group-select').innerHTML = buildGroupOptionsHtml(newCharId, ch?.defaultGroupId);
  });

  $('m-btn-manage-char-rx').addEventListener('click', () => {
    closeModal();
    regexBindTab = 'character';
    regexSelectedCharId = archive.characterId;
    switchMainView('view-regex');
  });

  $('m-btn-export-stbox').addEventListener('click', () => {
    const ch = getCharacterById(archive.characterId);
    const safeName = (archive.title || 'archive').replace(/[\\/:*?"<>|]/g, '_');
    const pkg = {
      type: 'st_vault_package',
      version: 2,
      exportedAt: new Date().toISOString(),
      title: archive.title,
      targetCharacter: { name: ch?.name || archive.charName, avatar: '' },
      targetGroup: getCharacterGroupName(ch, archive.groupId),
      userName: archive.userName,
      cssThemeId: archive.cssThemeId,
      customCss: archive.customCss,
      characterRegex: getCharacterLocalRules(archive.characterId),
      messages: archive.messages,
    };
    if (archive.chat_variables && typeof archive.chat_variables === 'object' && Object.keys(archive.chat_variables).length > 0) {
      pkg.chat_variables = archive.chat_variables;
    }
    downloadTextFile(`${safeName}.stbox.json`, JSON.stringify(pkg, null, 2));
    showToast('已导出单篇 v2 归档文件');
  });

  $('m-btn-export-txt').addEventListener('click', () => {
    const safeName = (archive.title || 'archive').replace(/[\\/:*?"<>|]/g, '_');
    const txt = (archive.messages || [])
      .map((m, i) => `【#${i + 1} ${m.name}】\n${m.mes || ''}`)
      .join('\n\n------------------------\n\n');
    downloadTextFile(`${safeName}.txt`, txt, 'text/plain;charset=utf-8');
    showToast('已导出纯文本文件');
  });

  $('m-btn-delete-doc').addEventListener('click', () => {
    openDangerConfirmModal({
      title: '确认删除整篇归档？',
      message: `确认删除整篇归档「${archive.title}」（共 ${(archive.messages || []).length} 楼）吗？删除后无法恢复。`,
      confirmLabel: '确认删除归档',
      onConfirm: async () => {
        state.archives = state.archives.filter(a => a.id !== archive.id);
        currentArchiveId = state.archives[0]?.id || null;
        await saveVaultState(state);
        $('view-library').setAttribute('data-mobile-detail', 'false');
        renderArchiveList();
        renderReader();
        showToast('已删除该篇归档');
      },
    });
  });
}

/* -------------------- Regex Studio: Global vs Character Local + Regex Groups -------------------- */
function getScopedRegexGroups(bindType, characterId) {
  return (state.regexGroups || [])
    .filter(g => g.bindType === bindType && (bindType === 'global' || g.characterId === characterId))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function getActiveRegexContext() {
  if (regexBindTab === 'character') {
    if (!regexSelectedCharId || !getCharacterById(regexSelectedCharId)) {
      regexSelectedCharId = state.characters[0]?.id || null;
    }
    return { bindType: 'character', characterId: regexSelectedCharId };
  }
  return { bindType: 'global', characterId: null };
}

function syncRegexScopeControls() {
  $('regex-scope-tabs').querySelectorAll('.chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.bind === regexBindTab);
  });

  const pickerWrap = $('regex-char-picker-wrap');
  const sel = $('regex-char-select');
  if (regexBindTab === 'character') {
    pickerWrap.style.display = 'flex';
    const ctx = getActiveRegexContext();
    if (!state.characters || state.characters.length === 0) {
      sel.innerHTML = `<option value="">（尚无角色）</option>`;
    } else {
      sel.innerHTML = state.characters.map(c => {
        const cnt = getCharacterLocalRules(c.id).length;
        return `<option value="${escapeHtml(c.id)}" ${c.id === ctx.characterId ? 'selected' : ''}>${escapeHtml(c.name)} (${cnt} 条局部正则)</option>`;
      }).join('');
    }
  } else {
    pickerWrap.style.display = 'none';
  }
}

function buildRegexOriginBadgeHtml(r) {
  if (!r || r.bindType === 'character') return '';
  if (r.sourceType === 'preset') {
    const label = r.presetName ? `预设 · ${r.presetName}` : '预设附加';
    return `<span class="badge badge-origin-preset" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
  }
  if (r.sourceType === 'global' || r.bindType !== 'character') {
    return `<span class="badge badge-origin-global" title="全局正则">全局</span>`;
  }
  return '';
}

function renderRuleItemHtml(r, scopeLabel) {
  const isSurface = r.mode !== 'direct';
  const modeText = isSurface ? '表面处理 ⇄' : '直接处理 ⇄';
  const scopeText = scopeLabel[r.scope] || '全部楼层';
  const promptOnlyBadge = isPromptOnlyRule(r)
    ? `<span class="badge badge-prompt-only" title="酒馆仅提示词（promptOnly）规则，离线阅读渲染时自动硬跳过">仅提示词·阅读跳过</span>`
    : '';
  const originBadge = buildRegexOriginBadgeHtml(r);
  return `
    <div class="rule-item ${r.enabled ? '' : 'disabled'}" data-rule-id="${escapeHtml(r.id)}">
      <div class="rule-row-top">
        <span class="rule-name" title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</span>
        <button
          type="button"
          class="ios-switch ${r.enabled ? 'on' : ''}"
          data-ract="toggle-enable"
          role="switch"
          aria-checked="${r.enabled ? 'true' : 'false'}"
          title="${r.enabled ? '点击停用此规则' : '点击启用此规则'}"
        ></button>
      </div>
      <code class="rule-pattern-preview" title="${escapeHtml(r.findRegex)}">${escapeHtml(r.findRegex)}</code>
      <div class="rule-row-bottom">
        <div class="rule-pill-group">
          <button
            type="button"
            class="rule-pill-btn ${isSurface ? 'pill-surface' : 'pill-direct'}"
            data-ract="toggle-mode"
            title="点击一键切换「表面处理 / 直接处理」"
          >${modeText}</button>
          <button
            type="button"
            class="rule-pill-btn pill-scope"
            data-ract="cycle-scope"
            title="点击切换生效楼层范围"
          >${escapeHtml(scopeText)}</button>
          ${originBadge}
          ${promptOnlyBadge}
          ${r.source === 'imported' ? `<span class="badge" style="color:var(--accent); font-size:10.5px;">导入</span>` : ''}
        </div>
        <div class="rule-tool-group">
          <button type="button" class="rule-tool-btn" data-ract="up" title="上移优先级">↑</button>
          <button type="button" class="rule-tool-btn" data-ract="down" title="下移优先级">↓</button>
          <button type="button" class="rule-tool-btn" data-ract="edit" title="编辑/分组">编辑</button>
          <span class="rule-tool-divider" aria-hidden="true"></span>
          <button type="button" class="rule-tool-btn rule-del-btn" data-ract="delete" title="删除规则">删</button>
        </div>
      </div>
    </div>
  `;
}

function renderRegexList() {
  syncRegexScopeControls();
  const listEl = $('regex-rule-list');
  const { bindType, characterId } = getActiveRegexContext();

  if (bindType === 'character' && !characterId) {
    listEl.innerHTML = `<div class="empty-state" style="padding:24px;"><p>当前还没有角色记录。导入或新建角色归档后，即可在这里管理该角色的局部正则。</p></div>`;
    return;
  }

  const scopedRules = state.regexRules.filter(r => {
    const matchBind = bindType === 'character'
      ? (r.bindType === 'character' && r.characterId === characterId)
      : (r.bindType !== 'character');
    if (!matchBind) return false;
    if (regexTabFilter === 'all') return true;
    return r.mode === regexTabFilter;
  });

  const groups = getScopedRegexGroups(bindType, characterId);
  const scopeLabel = { all: '全部楼层', ai: '仅 AI 回复', user: '仅用户消息' };

  if (scopedRules.length === 0 && groups.length === 0) {
    const emptyHint = bindType === 'character'
      ? '该角色下暂无局部正则规则。酒馆随附导入的角色局部正则会出现在这里，也可点击右上角手动新建或导入。'
      : '当前分类下暂无全局正则规则，可点击右上角新建或直接导入酒馆正则 JSON。';
    listEl.innerHTML = `<div class="empty-state" style="padding:24px;"><p>${emptyHint}</p></div>`;
    return;
  }

  const validGroupIds = new Set(groups.map(g => g.id));
  const ungroupedRules = scopedRules.filter(r => !r.groupId || !validGroupIds.has(r.groupId));

  let html = '';

  // 1. Custom Regex Groups
  for (const g of groups) {
    const gRules = scopedRules.filter(r => r.groupId === g.id);
    const isCollapsed = collapsedRegexGroupIds.has(g.id);
    const enabledCount = gRules.filter(r => r.enabled).length;
    const groupOn = g.enabled !== false;
    const countLabel = groupOn
      ? `(已开 ${enabledCount}/${gRules.length})`
      : `(保留 ${enabledCount}/${gRules.length} 条原状态)`;

    html += `
      <div class="regex-group-block ${isCollapsed ? 'collapsed' : ''} ${groupOn ? '' : 'group-disabled'}" data-rgrp-id="${escapeHtml(g.id)}">
        <div class="regex-group-head" data-toggle-rgrp="${escapeHtml(g.id)}">
          <div class="group-section-title" style="flex-wrap:wrap;">
            <span>${isCollapsed ? '▸' : '▾'}</span>
            <span>${escapeHtml(g.name)}</span>
            ${groupOn ? '' : '<span class="regex-group-off-tag">总闸已关</span>'}
            <span style="color:var(--text-muted); font-weight:400;">${countLabel}</span>
          </div>
          <div class="regex-group-head-actions">
            <button
              type="button"
              class="btn btn-sm ${groupOn ? 'btn-toggle on' : ''}"
              data-master-rgrp-id="${escapeHtml(g.id)}"
              data-master-rgrp-name="${escapeHtml(g.name)}"
              title="非破坏性整组总闸：关闭时保留组内每条正则各自的开关状态，重新开启后按原状态恢复"
            >总闸: ${groupOn ? '开' : '关'}</button>
            <button type="button" class="icon-btn" data-rename-rgrp="${escapeHtml(g.id)}">改名</button>
            <button type="button" class="icon-btn" data-del-rgrp="${escapeHtml(g.id)}" style="color:var(--danger);" title="删除分组（规则自动移至未分组）">删组</button>
          </div>
        </div>
        <div class="regex-group-body">
          ${gRules.length > 0
            ? gRules.map(r => renderRuleItemHtml(r, scopeLabel)).join('')
            : `<div class="group-empty-hint">该正则分组暂无规则（点击任意规则的「编辑/分组」可移入）</div>`
          }
        </div>
      </div>
    `;
  }

  // 2. Ungrouped ("未分组") Block
  const ungroupedKey = `__ungrouped_${bindType}_${characterId || 'global'}`;
  const isUngroupedCollapsed = collapsedRegexGroupIds.has(ungroupedKey);
  const ugEnabledCount = ungroupedRules.filter(r => r.enabled).length;
  const ugGroupOn = isUngroupedRegexEnabled(state, bindType, characterId);
  const ugCountLabel = ugGroupOn
    ? `(已开 ${ugEnabledCount}/${ungroupedRules.length})`
    : `(保留 ${ugEnabledCount}/${ungroupedRules.length} 条原状态)`;

  html += `
    <div class="regex-group-block ${isUngroupedCollapsed ? 'collapsed' : ''} ${ugGroupOn ? '' : 'group-disabled'}">
      <div class="regex-group-head" data-toggle-rgrp="${escapeHtml(ungroupedKey)}">
        <div class="group-section-title" style="flex-wrap:wrap;">
          <span>${isUngroupedCollapsed ? '▸' : '▾'}</span>
          <span>未分组</span>
          ${ugGroupOn ? '' : '<span class="regex-group-off-tag">总闸已关</span>'}
          <span style="color:var(--text-muted); font-weight:400;">${ugCountLabel}</span>
        </div>
        <div class="regex-group-head-actions">
          ${ungroupedRules.length > 0 ? `
            <button
              type="button"
              class="btn btn-sm ${ugGroupOn ? 'btn-toggle on' : ''}"
              data-master-ungrouped="1"
              data-ug-bind="${escapeHtml(bindType)}"
              data-ug-char="${escapeHtml(characterId || '')}"
              title="非破坏性整组总闸：关闭时保留每条未分组正则的开关状态，重新开启后按原状态恢复"
            >总闸: ${ugGroupOn ? '开' : '关'}</button>
          ` : ''}
        </div>
      </div>
      <div class="regex-group-body">
        ${ungroupedRules.length > 0
          ? ungroupedRules.map(r => renderRuleItemHtml(r, scopeLabel)).join('')
          : `<div class="group-empty-hint">无未分组规则</div>`
        }
      </div>
    </div>
  `;

  listEl.innerHTML = html;

  // Bind regex group header toggles & actions
  listEl.querySelectorAll('[data-toggle-rgrp]').forEach(head => {
    head.addEventListener('click', () => {
      const key = head.dataset.toggleRgrp;
      if (collapsedRegexGroupIds.has(key)) collapsedRegexGroupIds.delete(key);
      else collapsedRegexGroupIds.add(key);
      renderRegexList();
    });
  });

  listEl.querySelectorAll('[data-master-rgrp-id]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const gid = btn.dataset.masterRgrpId;
      const gName = btn.dataset.masterRgrpName || '分组';
      const nowOn = toggleRegexGroupEnabled(state, gid);
      if (nowOn === null) return;
      await saveVaultState(state);
      renderRegexList();
      renderArchiveList();
      renderReader();
      updateSandboxPreview();
      showToast(nowOn
        ? `已开启「${gName}」总闸（已按组内各条正则原状态恢复生效）`
        : `已关闭「${gName}」总闸（已保留组内各条正则原开关状态）`);
    });
  });

  listEl.querySelectorAll('[data-master-ungrouped]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const bType = btn.dataset.ugBind || 'global';
      const cId = btn.dataset.ugChar || null;
      const nowOn = toggleUngroupedRegexEnabled(state, bType, cId);
      await saveVaultState(state);
      renderRegexList();
      renderArchiveList();
      renderReader();
      updateSandboxPreview();
      showToast(nowOn
        ? '已开启「未分组」总闸（已按各条正则原状态恢复生效）'
        : '已关闭「未分组」总闸（已保留组内各条正则原开关状态）');
    });
  });

  listEl.querySelectorAll('[data-rename-rgrp]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const g = state.regexGroups.find(x => x.id === btn.dataset.renameRgrp);
      if (g) openRenameRegexGroupModal(g);
    });
  });

  listEl.querySelectorAll('[data-del-rgrp]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const g = state.regexGroups.find(x => x.id === btn.dataset.delRgrp);
      if (!g) return;
      openDangerConfirmModal({
        title: '确认删除正则分组？',
        message: `确认删除正则分组「${g.name}」吗？分组内的规则会自动保留并移至「未分组」。`,
        confirmLabel: '确认删除分组',
        onConfirm: async () => {
          deleteRegexGroup(state, g.id);
          await saveVaultState(state);
          renderRegexList();
          showToast(`已删除正则分组「${g.name}」，规则已移至未分组`);
        },
      });
    });
  });

  // Bind individual rule actions
  listEl.querySelectorAll('.rule-item').forEach(el => {
    const ruleId = el.dataset.ruleId;
    el.querySelectorAll('[data-ract]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.ract;
        const idx = state.regexRules.findIndex(x => x.id === ruleId);
        if (idx === -1) return;
        const rule = state.regexRules[idx];

        if (act === 'toggle-enable') {
          rule.enabled = !rule.enabled;
        } else if (act === 'toggle-mode') {
          rule.mode = rule.mode === 'direct' ? 'surface' : 'direct';
          showToast(`已将「${rule.name}」切换为${rule.mode === 'direct' ? '直接处理' : '表面处理'}`);
        } else if (act === 'cycle-scope') {
          const order = ['all', 'ai', 'user'];
          const names = { all: '全部楼层', ai: '仅 AI 回复', user: '仅用户' };
          const curIdx = order.indexOf(rule.scope);
          rule.scope = order[(curIdx + 1) % order.length];
          rule.placement = rule.scope === 'user' ? [1] : rule.scope === 'ai' ? [2] : [1, 2];
          showToast(`已切换范围：${names[rule.scope]}`);
        } else if (act === 'up' || act === 'down') {
          const peers = state.regexRules
            .map((item, i) => ({ item, i }))
            .filter(({ item }) =>
              item.bindType === rule.bindType &&
              item.characterId === rule.characterId &&
              (item.groupId || null) === (rule.groupId || null)
            );
          const pos = peers.findIndex(p => p.i === idx);
          const swapPos = act === 'up' ? pos - 1 : pos + 1;
          if (swapPos >= 0 && swapPos < peers.length) {
            const targetIdx = peers[swapPos].i;
            [state.regexRules[idx], state.regexRules[targetIdx]] = [state.regexRules[targetIdx], state.regexRules[idx]];
          }
        } else if (act === 'edit') {
          openRegexEditModal(rule);
          return;
        } else if (act === 'delete') {
          openDangerConfirmModal({
            title: '确认删除正则规则？',
            message: `确认删除正则规则「${rule.name}」吗？删除后无法恢复。`,
            confirmLabel: '确认删除规则',
            onConfirm: async () => {
              const delIdx = state.regexRules.findIndex(x => x.id === ruleId);
              if (delIdx !== -1) state.regexRules.splice(delIdx, 1);
              await saveVaultState(state);
              renderRegexList();
              renderArchiveList();
              renderReader();
              updateSandboxPreview();
              showToast(`已删除规则「${rule.name}」`);
            },
          });
          return;
        }

        await saveVaultState(state);
        renderRegexList();
        renderArchiveList();
        renderReader();
        updateSandboxPreview();
      });
    });
  });
}

function openNewRegexGroupModal() {
  const { bindType, characterId } = getActiveRegexContext();
  if (bindType === 'character' && !characterId) {
    showToast('请先创建或导入角色归档，再为其建立局部正则分组');
    return;
  }
  const scopeDesc = bindType === 'character'
    ? `角色「${getCharacterById(characterId)?.name || ''}」局部正则`
    : '全局正则';

  openModal({
    title: `新建正则分组（${scopeDesc}）`,
    bodyHtml: `
      <div class="form-group">
        <label class="form-label">正则分组名称</label>
        <input type="text" id="m-rgrp-name" class="input-field" placeholder="例如：状态栏美化、思维链清洗" />
      </div>
    `,
    footerButtons: [
      { label: '取消', onClick: closeModal },
      {
        label: '创建分组',
        className: 'btn-primary',
        onClick: async () => {
          const name = $('m-rgrp-name').value.trim();
          if (!name) {
            showToast('请输入分组名称');
            return;
          }
          createRegexGroup(state, { name, bindType, characterId });
          await saveVaultState(state);
          closeModal();
          renderRegexList();
          showToast(`已新建正则分组「${name}」`);
        },
      },
    ],
  });
}

function openRenameRegexGroupModal(group) {
  openModal({
    title: '重命名正则分组',
    bodyHtml: `
      <div class="form-group">
        <label class="form-label">新分组名称</label>
        <input type="text" id="m-rgrp-rename" class="input-field" value="${escapeHtml(group.name)}" />
      </div>
    `,
    footerButtons: [
      { label: '取消', onClick: closeModal },
      {
        label: '保存',
        className: 'btn-primary',
        onClick: async () => {
          const name = $('m-rgrp-rename').value.trim();
          if (!name) return;
          renameRegexGroup(state, group.id, name);
          await saveVaultState(state);
          closeModal();
          renderRegexList();
          showToast('正则分组已重命名');
        },
      },
    ],
  });
}

function openRegexEditModal(existingRule = null) {
  const activeCtx = getActiveRegexContext();
  const r = existingRule || {
    id: 'rx_' + Date.now(),
    name: '',
    findRegex: '/<tag>([\\s\\S]*?)<\\/tag>/gi',
    replaceString: '$1',
    trimStrings: [],
    mode: 'surface',
    scope: 'ai',
    enabled: true,
    bindType: activeCtx.bindType,
    characterId: activeCtx.characterId,
    groupId: null,
    source: 'manual',
  };

  const charOptionsHtml = (state.characters || []).map(c => (
    `<option value="${escapeHtml(c.id)}" ${c.id === r.characterId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
  )).join('');

  const buildRegexGroupOptions = (bType, cId, activeGid) => {
    const groups = getScopedRegexGroups(bType, cId);
    let opts = `<option value="" ${!activeGid ? 'selected' : ''}>未分组</option>`;
    for (const g of groups) {
      opts += `<option value="${escapeHtml(g.id)}" ${g.id === activeGid ? 'selected' : ''}>${escapeHtml(g.name)}</option>`;
    }
    return opts;
  };

  openModal({
    title: existingRule ? '编辑正则规则与分组' : '新建正则规则',
    bodyHtml: `
      <div class="form-group">
        <label class="form-label">规则名称</label>
        <input type="text" id="m-rx-name" class="input-field" value="${escapeHtml(r.name)}" placeholder="例如：状态栏转 HTML 卡片" />
      </div>
      <div class="grid-2">
        <div class="form-group">
          <label class="form-label">正则作用域</label>
          <select id="m-rx-bind" class="select-field">
            <option value="global" ${r.bindType !== 'character' ? 'selected' : ''}>全局正则（所有角色生效）</option>
            <option value="character" ${r.bindType === 'character' ? 'selected' : ''} ${(state.characters || []).length === 0 ? 'disabled' : ''}>角色局部正则（仅绑定角色生效）</option>
          </select>
        </div>
        <div class="form-group" id="m-rx-char-wrap" style="display:${r.bindType === 'character' ? 'flex' : 'none'};">
          <label class="form-label">绑定角色</label>
          <select id="m-rx-char" class="select-field">${charOptionsHtml}</select>
        </div>
      </div>
      <div class="grid-2">
        <div class="form-group">
          <label class="form-label">所属正则分组</label>
          <select id="m-rx-group" class="select-field">${buildRegexGroupOptions(r.bindType || 'global', r.characterId, r.groupId)}</select>
        </div>
        <div class="form-group">
          <label class="form-label">处理方式（酒馆双模式）</label>
          <select id="m-rx-mode" class="select-field">
            <option value="surface" ${r.mode !== 'direct' ? 'selected' : ''}>表面处理（仅渲染层生效，不改原文）</option>
            <option value="direct" ${r.mode === 'direct' ? 'selected' : ''}>直接处理（执行时永久改写储存原文）</option>
          </select>
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">作用楼层范围</label>
        <select id="m-rx-scope" class="select-field">
          <option value="ai" ${r.scope === 'ai' ? 'selected' : ''}>仅 AI / 角色回复</option>
          <option value="user" ${r.scope === 'user' ? 'selected' : ''}>仅用户消息</option>
          <option value="all" ${r.scope === 'all' ? 'selected' : ''}>全部楼层</option>
        </select>
      </div>
      <div class="form-group">
        <label class="form-label">查找正则表达式（支持酒馆 <code>/表达式/flags</code> 格式或纯正则）</label>
        <input type="text" id="m-rx-find" class="input-field" style="font-family:var(--font-mono);" value="${escapeHtml(r.findRegex)}" />
      </div>
      <div class="form-group">
        <label class="form-label">替换为（支持 <code>$1</code> 捕获组、HTML 标签及 <code>{{user}}</code> / <code>{{char}}</code>）</label>
        <textarea id="m-rx-replace" class="textarea-field code-editor" rows="5">${escapeHtml(r.replaceString)}</textarea>
      </div>
      <div class="form-group">
        <label class="form-label">修剪字符串 Trim Strings（可选，每行一个，与酒馆一致）</label>
        <textarea id="m-rx-trim" class="textarea-field code-editor" rows="2">${escapeHtml((r.trimStrings || []).join('\n'))}</textarea>
      </div>
    `,
    footerButtons: [
      { label: '取消', onClick: closeModal },
      {
        label: '保存规则',
        className: 'btn-primary',
        onClick: async () => {
          const findRegex = $('m-rx-find').value.trim();
          if (!findRegex) {
            showToast('查找正则不能为空');
            return;
          }
          const bindType = $('m-rx-bind').value === 'character' ? 'character' : 'global';
          const characterId = bindType === 'character' ? ($('m-rx-char').value || state.characters[0]?.id || null) : null;
          const groupId = $('m-rx-group').value || null;
          const targetGroupObj = groupId ? (state.regexGroups || []).find(g => g.id === groupId) : null;
          const resolvedGroupName = targetGroupObj ? targetGroupObj.name : '';
          const groupChanged = existingRule
            ? (groupId || null) !== (existingRule.groupId || null)
            : Boolean(groupId);
          const hasNonDefaultGroup = Boolean(resolvedGroupName && !isDefaultPlaceholderGroupName(resolvedGroupName));
          const groupLockedByUser = bindType !== 'character'
            && hasNonDefaultGroup
            && (groupChanged || Boolean(r.groupLockedByUser));

          const scope = $('m-rx-scope').value;
          const resolvedSourceType = bindType === 'character'
            ? 'local'
            : (r.sourceType === 'preset' ? 'preset' : 'global');
          const updated = {
            id: r.id,
            name: $('m-rx-name').value.trim() || '未命名正则',
            findRegex,
            replaceString: $('m-rx-replace').value,
            trimStrings: $('m-rx-trim').value.split('\n').map(s => s.trim()).filter(Boolean),
            mode: $('m-rx-mode').value,
            scope,
            placement: scope === 'user' ? [1] : scope === 'ai' ? [2] : [1, 2],
            promptOnly: Boolean(r.promptOnly),
            markdownOnly: Boolean(r.markdownOnly),
            substituteRegex: r.substituteRegex ?? 0,
            minDepth: r.minDepth ?? null,
            maxDepth: r.maxDepth ?? null,
            enabled: r.enabled,
            bindType,
            characterId,
            groupId,
            group: resolvedGroupName,
            groupLockedByUser,
            sourceType: resolvedSourceType,
            source: r.source || 'manual',
            order: typeof r.order === 'number' ? r.order : state.regexRules.length,
          };
          if (r.presetName && resolvedSourceType === 'preset') updated.presetName = r.presetName;
          if (r.originGroup) updated.originGroup = r.originGroup;

          if (existingRule) {
            const idx = state.regexRules.findIndex(x => x.id === r.id);
            if (idx !== -1) state.regexRules[idx] = updated;
          } else {
            state.regexRules.push(updated);
          }

          if (bindType !== 'character') {
            if (groupLockedByUser) {
              recordRegexGroupLocation(state, updated, resolvedGroupName);
            } else if (groupChanged || !hasNonDefaultGroup) {
              recordRegexGroupLocation(state, updated, '');
            }
          }

          await saveVaultState(state);
          closeModal();
          renderRegexList();
          renderArchiveList();
          renderReader();
          updateSandboxPreview();
          showToast('正则规则已保存');
        },
      },
    ],
  });

  const refreshGroupDropdown = () => {
    const bType = $('m-rx-bind').value === 'character' ? 'character' : 'global';
    $('m-rx-char-wrap').style.display = bType === 'character' ? 'flex' : 'none';
    const cId = bType === 'character' ? $('m-rx-char').value : null;
    $('m-rx-group').innerHTML = buildRegexGroupOptions(bType, cId, '');
  };

  $('m-rx-bind').addEventListener('change', refreshGroupDropdown);
  $('m-rx-char').addEventListener('change', refreshGroupDropdown);
}

function updateSandboxPreview() {
  const raw = $('sandbox-raw-input').value;
  const { bindType, characterId } = getActiveRegexContext();
  const charObj = characterId ? getCharacterById(characterId) : null;
  const macroCtx = {
    userName: state.settings.fallbackUserName || '旅人',
    charName: charObj?.name || '林栖',
    lastMessageId: 0,
  };
  const rulesToRun = (bindType === 'character' && characterId
    ? [...getGlobalRegexRules(), ...getCharacterLocalRules(characterId)]
    : getGlobalRegexRules()
  ).filter(r => isRuleGroupEnabled(state, r));

  const afterRegex = applyRegexPipeline(raw, rulesToRun, {
    mode: 'surface',
    isUser: false,
    macroCtx,
  });
  const { html, extractedStyles, trackACards, staticShadowCards } = renderFloorMarkup(afterRegex, macroCtx, {
    cotEnabled: state.settings.cotFoldEnabled !== false,
    cotRules: state.settings.cotRules || [],
  });
  const defaultTheme = state.cssThemes.find(t => t.id === state.settings.defaultCssThemeId) || state.cssThemes[0];
  mountShadowFloor($('sandbox-preview-host'), {
    html,
    extractedStyles,
    trackACards,
    staticShadowCards,
    globalCss: defaultTheme ? defaultTheme.css : '',
    frontendCardRenderEnabled: state.settings.frontendCardRenderEnabled !== false,
    cardContext: {
      userName: macroCtx.userName,
      charName: macroCtx.charName,
      floorIdx: 0,
    },
  });
}

/* -------------------- CoT Recognition Rules Manager -------------------- */
function formatCotRulePreview(rule) {
  if (!rule) return '';
  if (rule.mode === 'regex') {
    return rule.regex || '';
  }
  const s = rule.startMarker || '(楼层开头)';
  const e = rule.endMarker || '';
  return `${s}...${e}`;
}

function openCotRulesModal() {
  const rules = Array.isArray(state.settings.cotRules) ? state.settings.cotRules : [];
  const masterOn = state.settings.cotFoldEnabled !== false;

  const rowsHtml = rules.length > 0
    ? rules.map(r => {
        const isRegex = r.mode === 'regex';
        const preview = formatCotRulePreview(r);
        const titleBadge = r.foldTitle ? `<span class="cot-mode-pill">标题: ${escapeHtml(r.foldTitle)}</span>` : '';
        const prefillBadge = (!isRegex && r.allowMissingStart) ? `<span class="cot-mode-pill is-prefill">Prefill</span>` : '';
        return `
          <div class="cot-rule-row ${r.enabled === false ? 'is-disabled' : ''}" data-cot-row="${escapeHtml(r.id)}">
            <div class="cot-rule-info">
              <div class="cot-rule-title-line">
                <span class="cot-rule-name">${escapeHtml(r.name)}</span>
                <span class="cot-mode-pill ${isRegex ? 'is-regex' : ''}">${isRegex ? '正则' : '首尾包裹'}</span>
                ${prefillBadge}
                ${titleBadge}
              </div>
              <div class="cot-rule-preview" title="${escapeHtml(preview)}">${escapeHtml(preview)}</div>
            </div>
            <div class="cot-rule-controls">
              <label class="cot-switch" title="启用/停用该规则">
                <input type="checkbox" data-cot-toggle="${escapeHtml(r.id)}" ${r.enabled !== false ? 'checked' : ''} />
                <span class="cot-switch-track"></span>
              </label>
              <button type="button" class="btn btn-sm" data-cot-edit="${escapeHtml(r.id)}">编辑</button>
              <button type="button" class="btn btn-sm" data-cot-del="${escapeHtml(r.id)}" style="color:var(--danger);">删</button>
            </div>
          </div>
        `;
      }).join('')
    : `<div class="empty-state" style="padding:22px 10px;"><p>当前暂无思维链识别规则，可点击「+ 添加规则」或「恢复默认」。</p></div>`;

  openModal({
    title: '思维链识别规则管理',
    bodyHtml: `
      <div class="cot-mgr-head">
        <label class="cot-master-toggle">
          <span class="cot-switch">
            <input type="checkbox" id="m-cot-master-toggle" ${masterOn ? 'checked' : ''} />
            <span class="cot-switch-track"></span>
          </span>
          <span>自动收纳思维链</span>
        </label>
        <div class="cot-mgr-actions">
          <button type="button" class="btn btn-sm" id="m-cot-restore-default">恢复默认</button>
          <button type="button" class="btn btn-sm btn-primary" id="m-cot-add-rule">+ 添加规则</button>
        </div>
      </div>
      <div class="cot-rule-list" id="m-cot-rule-list">
        ${rowsHtml}
      </div>
    `,
    footerButtons: [
      { label: '完成', className: 'btn-primary', onClick: closeModal },
    ],
  });

  const masterEl = $('m-cot-master-toggle');
  if (masterEl) {
    masterEl.addEventListener('change', async () => {
      state.settings.cotFoldEnabled = masterEl.checked;
      await saveVaultState(state);
      renderReader();
      updateSandboxPreview();
      showToast(masterEl.checked ? '已开启自动收纳思维链' : '已关闭自动收纳思维链');
    });
  }

  const addBtn = $('m-cot-add-rule');
  if (addBtn) {
    addBtn.addEventListener('click', () => openCotRuleEditorModal(null));
  }

  const restoreBtn = $('m-cot-restore-default');
  if (restoreBtn) {
    restoreBtn.addEventListener('click', async () => {
      state.settings.cotRules = createDefaultCotRules();
      await saveVaultState(state);
      renderReader();
      updateSandboxPreview();
      openCotRulesModal();
      showToast('已恢复默认思维链识别规则');
    });
  }

  const listEl = $('m-cot-rule-list');
  if (listEl) {
    listEl.querySelectorAll('[data-cot-toggle]').forEach(chk => {
      chk.addEventListener('change', async () => {
        const id = chk.dataset.cotToggle;
        const rule = (state.settings.cotRules || []).find(x => x.id === id);
        if (!rule) return;
        rule.enabled = chk.checked;
        const row = listEl.querySelector(`[data-cot-row="${CSS.escape(id)}"]`);
        if (row) row.classList.toggle('is-disabled', !chk.checked);
        await saveVaultState(state);
        renderReader();
        updateSandboxPreview();
      });
    });

    listEl.querySelectorAll('[data-cot-edit]').forEach(btn => {
      btn.addEventListener('click', () => {
        const rule = (state.settings.cotRules || []).find(x => x.id === btn.dataset.cotEdit);
        if (rule) openCotRuleEditorModal(rule);
      });
    });

    listEl.querySelectorAll('[data-cot-del]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.cotDel;
        const target = (state.settings.cotRules || []).find(x => x.id === id);
        state.settings.cotRules = (state.settings.cotRules || []).filter(x => x.id !== id);
        await saveVaultState(state);
        renderReader();
        updateSandboxPreview();
        openCotRulesModal();
        showToast(`已删除规则「${target?.name || id}」`);
      });
    });
  }
}

function openCotRuleEditorModal(existingRule = null) {
  const isEdit = Boolean(existingRule);
  let activeMode = existingRule?.mode === 'regex' ? 'regex' : 'pair';

  openModal({
    title: isEdit ? '编辑思维链识别规则' : '添加思维链识别规则',
    bodyHtml: `
      <div class="form-group">
        <label class="form-label" for="m-cot-name">规则名称</label>
        <input type="text" id="m-cot-name" class="input-field" value="${escapeHtml(existingRule?.name || '')}" placeholder="例如：中文方括号思考 / 代码块 thought" />
      </div>
      <div class="form-group">
        <label class="form-label">识别模式</label>
        <div class="cot-mode-tabs" id="m-cot-mode-tabs">
          <button type="button" class="cot-mode-tab ${activeMode === 'pair' ? 'active' : ''}" data-cot-mode="pair">首尾包裹</button>
          <button type="button" class="cot-mode-tab ${activeMode === 'regex' ? 'active' : ''}" data-cot-mode="regex">正则表达式</button>
        </div>
      </div>
      <div id="m-cot-pair-fields" style="display:${activeMode === 'pair' ? 'block' : 'none'};">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label" for="m-cot-start">开头标记</label>
            <input type="text" id="m-cot-start" class="input-field" style="font-family:var(--font-mono);" value="${escapeHtml(existingRule?.startMarker || '')}" placeholder="例如：【思考】 或 \`\`\`thought" />
          </div>
          <div class="form-group">
            <label class="form-label" for="m-cot-end">结尾标记</label>
            <input type="text" id="m-cot-end" class="input-field" style="font-family:var(--font-mono);" value="${escapeHtml(existingRule?.endMarker || '')}" placeholder="例如：【/思考】 或 \`\`\`" />
          </div>
        </div>
        <label style="display:flex; align-items:center; gap:8px; font-size:13px; cursor:pointer; margin-bottom:10px;">
          <input type="checkbox" id="m-cot-prefill" ${existingRule?.allowMissingStart ? 'checked' : ''} />
          <span>允许缺少开头标记 (Prefill)</span>
        </label>
        <div class="cot-editor-hint" style="margin-top:-6px; margin-bottom:10px;">
          勾选后，仅当楼层首个结尾标记之前找不到开头标记时，才会从楼层开头截取至首个结尾标记。
        </div>
      </div>
      <div id="m-cot-regex-fields" style="display:${activeMode === 'regex' ? 'block' : 'none'};">
        <div class="form-group">
          <label class="form-label" for="m-cot-regex">正则表达式</label>
          <input type="text" id="m-cot-regex" class="input-field" style="font-family:var(--font-mono);" value="${escapeHtml(existingRule?.regex || '')}" placeholder="例如：/<my_cot[^>]*>([\\s\\S]*?)<\\/my_cot>/gi" />
          <div class="cot-editor-hint">兼容 <code>/pattern/flags</code> 与裸正则；若包含第 1 捕获组 <code>($1)</code>，将优先提取 <code>$1</code> 作为折叠正文。</div>
          <div class="cot-editor-error" id="m-cot-regex-error"></div>
        </div>
      </div>
      <div class="form-group" style="margin-bottom:0;">
        <label class="form-label" for="m-cot-fold-title">折叠栏标题（可选）</label>
        <input type="text" id="m-cot-fold-title" class="input-field" value="${escapeHtml(existingRule?.foldTitle || '')}" placeholder="留空默认显示「思考过程」" />
      </div>
      <div class="cot-editor-error" id="m-cot-form-error"></div>
    `,
    footerButtons: [
      { label: '返回', onClick: openCotRulesModal },
      {
        label: '保存规则',
        className: 'btn-primary',
        onClick: async () => {
          const nameVal = $('m-cot-name').value.trim();
          const foldTitleVal = $('m-cot-fold-title').value.trim();
          const formErrEl = $('m-cot-form-error');
          formErrEl.textContent = '';

          let nextRule = null;
          if (activeMode === 'pair') {
            const startMarker = $('m-cot-start').value;
            const endMarker = $('m-cot-end').value;
            const allowMissingStart = Boolean($('m-cot-prefill').checked);
            if (!endMarker.trim()) {
              formErrEl.textContent = '请填写结尾标记';
              return;
            }
            if (!allowMissingStart && !startMarker.trim()) {
              formErrEl.textContent = '请填写开头标记（或勾选允许缺少开头标记）';
              return;
            }
            nextRule = {
              id: existingRule?.id || `cot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              name: nameVal || `${startMarker.trim() || '(开头)'}...${endMarker.trim()}`,
              enabled: existingRule ? existingRule.enabled !== false : true,
              mode: 'pair',
              startMarker,
              endMarker,
              allowMissingStart,
              regex: '',
              foldTitle: foldTitleVal,
            };
          } else {
            const regexStr = $('m-cot-regex').value.trim();
            const check = validateCotRegexInput(regexStr);
            if (!check.ok) {
              $('m-cot-regex-error').textContent = `正则语法错误：${check.error}`;
              return;
            }
            nextRule = {
              id: existingRule?.id || `cot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              name: nameVal || regexStr.slice(0, 28),
              enabled: existingRule ? existingRule.enabled !== false : true,
              mode: 'regex',
              startMarker: '',
              endMarker: '',
              allowMissingStart: false,
              regex: regexStr,
              foldTitle: foldTitleVal,
            };
          }

          const list = Array.isArray(state.settings.cotRules) ? [...state.settings.cotRules] : [];
          if (isEdit) {
            const idx = list.findIndex(r => r.id === existingRule.id);
            if (idx >= 0) list[idx] = nextRule;
            else list.push(nextRule);
          } else {
            list.push(nextRule);
          }
          state.settings.cotRules = normalizeCotRules(list);
          await saveVaultState(state);
          renderReader();
          updateSandboxPreview();
          openCotRulesModal();
          showToast(isEdit ? `已更新规则「${nextRule.name}」` : `已添加规则「${nextRule.name}」`);
        },
      },
    ],
  });

  const syncModeUi = () => {
    const pairWrap = $('m-cot-pair-fields');
    const regexWrap = $('m-cot-regex-fields');
    if (pairWrap) pairWrap.style.display = activeMode === 'pair' ? 'block' : 'none';
    if (regexWrap) regexWrap.style.display = activeMode === 'regex' ? 'block' : 'none';
    document.querySelectorAll('#m-cot-mode-tabs [data-cot-mode]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.cotMode === activeMode);
    });
    const formErr = $('m-cot-form-error');
    if (formErr) formErr.textContent = '';
  };

  document.querySelectorAll('#m-cot-mode-tabs [data-cot-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      activeMode = btn.dataset.cotMode === 'regex' ? 'regex' : 'pair';
      syncModeUi();
    });
  });

  const regexInput = $('m-cot-regex');
  const regexErr = $('m-cot-regex-error');
  if (regexInput && regexErr) {
    const runLiveCheck = () => {
      const val = regexInput.value.trim();
      if (!val) {
        regexErr.textContent = '';
        return;
      }
      const res = validateCotRegexInput(val);
      regexErr.textContent = res.ok ? '' : `正则语法错误：${res.error}`;
    };
    regexInput.addEventListener('input', runLiveCheck);
    runLiveCheck();
  }
}

/* -------------------- CSS Studio -------------------- */
function renderCssStudio() {
  const sel = $('css-theme-selector');
  const currentId = state.settings.defaultCssThemeId || state.cssThemes[0]?.id;
  sel.innerHTML = state.cssThemes.map(t => (
    `<option value="${escapeHtml(t.id)}" ${t.id === currentId ? 'selected' : ''}>${escapeHtml(t.name)}</option>`
  )).join('');

  const activeTheme = state.cssThemes.find(t => t.id === sel.value) || state.cssThemes[0];
  if (activeTheme) {
    $('css-theme-name-input').value = activeTheme.name;
    $('css-code-editor').value = activeTheme.css;
  }
}

/* -------------------- Sync, Local Receiver & Full Vault Backup -------------------- */
function buildFullBackupObject() {
  return {
    ...state,
    readerBgImage: '', // Keep backups lightweight; presets only carry reference IDs
    type: 'st_vault_full_backup',
    version: 2,
    exportedAt: new Date().toISOString(),
  };
}

function buildConfigOnlyBackupObject() {
  return {
    type: 'st_vault_config_backup',
    version: 2,
    exportedAt: new Date().toISOString(),
    settings: state.settings,
    regexGroups: state.regexGroups,
    regexRules: state.regexRules,
    regex_group_locations: state.regex_group_locations || {},
    cssThemes: state.cssThemes,
  };
}

async function applyParsedBackupObject(parsed, mode) {
  if (!parsed || (!Array.isArray(parsed.archives) && !Array.isArray(parsed.regexRules) && !Array.isArray(parsed.cssThemes))) {
    throw new Error('不是有效的备份数据格式');
  }
  if (mode === 'replace') {
    state = replaceVaultStates(state, parsed);
    showToast(`还原成功：当前共 ${state.characters.length} 个角色、${state.archives.length} 篇归档、${state.regexRules.length} 条正则`);
  } else {
    state = mergeVaultStates(state, parsed);
    showToast(`合并成功：当前共 ${state.characters.length} 个角色、${state.archives.length} 篇归档、${state.regexRules.length} 条正则`);
  }
  currentArchiveId = state.archives[0]?.id || null;
  selectedCharacterId = null;
  await saveReaderBgImage(state, state.readerBgImage || '');
  applyAppTheme(state.settings.theme);
  applyReaderAppearance();
  syncOpsDrawerUi();
  await saveVaultState(state);
  renderArchiveList();
  renderReader();
  renderSyncStats();
}

function openTextBackupModal() {
  const textSafeObj = { ...buildFullBackupObject(), readerBgImage: '' };
  const fullJson = JSON.stringify(textSafeObj);
  openModal({
    title: '复制 / 粘贴全量备份码（免文件下载迁移）',
    bodyHtml: `
      <p style="margin-top:0; font-size:13px; color:var(--text-secondary);">
        当手机浏览器或内嵌窗口限制文件下载时，可直接复制下方完整备份码（包含所有角色与分组、聊天消息、全局与角色局部正则、CSS 方案及本地设置），在新设备粘贴即可一键还原。
      </p>
      <div style="display:flex; gap:8px; margin-bottom:10px; flex-wrap:wrap;">
        <button type="button" class="btn btn-sm btn-primary" id="m-btn-copy-backup">一键复制当前全部备份码</button>
        <button type="button" class="btn btn-sm" id="m-btn-fill-config-only">切换为仅复制配置（正则+CSS+设置）</button>
        <button type="button" class="btn btn-sm" id="m-btn-clear-paste">清空输入框以准备粘贴导入</button>
      </div>
      <textarea id="m-backup-textarea" class="textarea-field code-editor" rows="10">${escapeHtml(fullJson)}</textarea>
    `,
    footerButtons: [
      { label: '关闭', onClick: closeModal },
      {
        label: '粘贴合并导入',
        onClick: async () => {
          try {
            const parsed = JSON.parse($('m-backup-textarea').value.trim());
            await applyParsedBackupObject(parsed, 'merge');
            closeModal();
          } catch (err) {
            showToast('备份码解析失败: ' + err.message);
          }
        },
      },
      {
        label: '粘贴覆盖还原',
        className: 'btn-danger',
        onClick: () => {
          let parsed;
          try {
            parsed = JSON.parse($('m-backup-textarea').value.trim());
          } catch (err) {
            showToast('备份码解析失败: ' + err.message);
            return;
          }
          openDangerConfirmModal({
            title: '确认覆盖还原全部数据？',
            message: `即将用粘贴的备份数据完全覆盖当前所有内容（现有 ${state.archives.length} 篇归档、${state.regexRules.length} 条正则与本地配置将被替换），此操作无法撤销！`,
            confirmLabel: '确认覆盖还原',
            onConfirm: async () => {
              try {
                await applyParsedBackupObject(parsed, 'replace');
              } catch (err) {
                showToast('覆盖还原失败: ' + err.message);
              }
            },
          });
        },
      },
    ],
  });

  $('m-btn-copy-backup').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('m-backup-textarea').value);
      showToast('已复制完整备份码到剪贴板');
    } catch (_) {
      $('m-backup-textarea').select();
      document.execCommand('copy');
      showToast('已选中并复制备份码');
    }
  });

  $('m-btn-fill-config-only').addEventListener('click', () => {
    $('m-backup-textarea').value = JSON.stringify(buildConfigOnlyBackupObject());
    showToast('已切换为纯配置备份码（全部正则 + CSS + 本地设置）');
  });

  $('m-btn-clear-paste').addEventListener('click', () => {
    $('m-backup-textarea').value = '';
    $('m-backup-textarea').focus();
  });
}

async function shareStaticDownloadViaSystem(url, filename, mimeType) {
  try {
    showToast('正在准备文件以唤起手机系统分享...');
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const res = await shareBlobViaSystemSheet(filename, blob, mimeType);
    if (!res.shared) {
      window.open(url, '_blank', 'noopener');
      showToast('当前内置窗口不支持系统文件分享，已尝试外跳浏览器下载');
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    window.open(url, '_blank', 'noopener');
  }
}

function renderSyncStats() {
  const totalCharsCount = (state.characters || []).length;
  const totalArchives = state.archives.length;
  const totalFloors = state.archives.reduce((sum, a) => sum + (a.messages?.length || 0), 0);
  const globalRxCount = getGlobalRegexRules().length;
  const charRxCount = state.regexRules.filter(r => r.bindType === 'character').length;
  const approxBytes = new Blob([JSON.stringify(state)]).size;
  const sizeKb = (approxBytes / 1024).toFixed(1);

  $('vault-stats-box').innerHTML = `
    <strong>本地可导出内容清单（v2 三级结构）：</strong><br />
    · 角色与归档：<strong>${totalCharsCount}</strong> 位角色 · <strong>${totalArchives}</strong> 篇记录（共 <strong>${totalFloors}</strong> 层楼 / 含分支）<br />
    · 正则规则配置：<strong>${globalRxCount}</strong> 条全局正则 + <strong>${charRxCount}</strong> 条角色局部正则 · <strong>${(state.regexGroups || []).length}</strong> 个正则分组<br />
    · CSS 渲染方案：<strong>${state.cssThemes.length}</strong> 套主题方案（含各篇独立附加 CSS）<br />
    · 本地偏好配置：日夜主题、字号 (${state.settings.readerFontSize || 15}px) 与视图设置 · 总计约 <strong>${sizeKb} KB</strong>
  `;

  $('chk-auto-direct-on-import').checked = Boolean(state.settings.autoDirectOnImport);
  $('import-default-folder').value = state.settings.defaultImportFolder || DEFAULT_GROUP_NAME;
  $('import-fallback-user').value = state.settings.fallbackUserName || 'User';
  updateReceiverUi();
}

function updateReceiverUi() {
  const badge = $('receiver-status-badge');
  const btn = $('btn-toggle-receiver');
  const dot = $('nav-receiver-dot');

  if (receiverOnline) {
    badge.textContent = '监听中 127.0.0.1:9527';
    badge.className = 'badge badge-surface';
    btn.textContent = '关闭本地接收';
    dot.classList.add('online');
  } else {
    badge.textContent = '已手动关闭';
    badge.className = 'badge';
    btn.textContent = '开启本地接收';
    dot.classList.remove('online');
  }
}

async function ingestNewArchiveObject(importBundle) {
  const {
    archive,
    targetCharacter,
    targetGroup,
    importedCharacterRegex,
    importedGlobalRegex,
    activePresetName,
  } = importBundle;
  const charObj = ensureCharacter(state, targetCharacter?.name || archive.charName, targetCharacter?.avatar || '');
  const groupId = ensureCharacterGroup(charObj, targetGroup);

  archive.characterId = charObj.id;
  archive.groupId = groupId;
  archive.charName = archive.charName || charObj.name;

  // Merge imported character-scoped & preset regex into corresponding regex groups
  const addedRx = mergeCharacterRegexRules(state, charObj.id, importedCharacterRegex || [], {
    defaultGroupName: charObj.name,
    activePresetName: activePresetName || '',
  });

  // Auto-sync active global_regexes from .stbox.json import or LAN push
  const globalSync = syncActiveGlobalRegexRules(state, importedGlobalRegex || []);

  let autoCleaned = 0;
  if (state.settings.autoDirectOnImport) {
    autoCleaned = runDirectRegexOnArchive(archive, { silent: true });
  }

  state.archives.unshift(archive);
  selectedCharacterId = charObj.id;
  collapsedArchiveGroupIds.delete(groupId);
  currentArchiveId = archive.id;
  await saveVaultState(state);
  renderArchiveList();
  renderReader();
  renderSyncStats();
  if (globalSync.synced > 0 || addedRx > 0) {
    renderRegexList();
    updateSandboxPreview();
  }

  const groupName = getCharacterGroupName(charObj, groupId);
  const rxHint = addedRx > 0 ? `，已按分组入库 ${addedRx} 条正则` : '';
  const cleanHint = autoCleaned > 0 ? `，自动直接清洗 ${autoCleaned} 楼` : '';
  showToast(`已归入「${charObj.name} / ${groupName}」（${archive.messages.length} 楼${rxHint}${cleanHint}）`);
  if (globalSync.synced > 0) {
    const grpPart = globalSync.groupUpdated > 0 ? `（含分组更新 ${globalSync.groupUpdated}）` : '';
    showToast(`全局/预设正则已同步：新增 ${globalSync.added}，更新 ${globalSync.updated}${grpPart}`);
  }
}

/* Global hook invoked by Android Native Local HTTP Receiver (127.0.0.1:9527) */
window.__onNativeStArchivePush = async (rawJsonStr) => {
  try {
    const bundle = parseArchiveFromContent(rawJsonStr, '酒馆直传归档.stbox.json', {
      defaultGroup: state.settings.defaultImportFolder,
      fallbackUser: state.settings.fallbackUserName,
    });
    await ingestNewArchiveObject(bundle);
  } catch (err) {
    console.error('[ST Vault] Failed to ingest pushed archive:', err);
    showToast('接收酒馆推送解析失败: ' + err.message);
  }
};

/* -------------------- Event Bindings -------------------- */
async function initApp() {
  setCardOfflineToastHandler((msg) => showToast(msg));
  ensureCardSandboxBridge();
  state = await loadVaultState();
  customFontsMeta = await listCustomFonts();
  const activeFamily = state?.settings?.readerStyle?.fontFamily;
  if (typeof activeFamily === 'string' && activeFamily.startsWith('custom:')) {
    const activeFontId = activeFamily.slice('custom:'.length);
    try {
      const loaded = await ensureCustomFontLoaded(activeFontId);
      if (!loaded) {
        state.settings.readerStyle.fontFamily = 'serif';
      }
    } catch (e) {
      console.warn('[ST Vault] Failed to restore custom font:', e);
      state.settings.readerStyle.fontFamily = 'serif';
    }
  }
  currentArchiveId = state.archives[0]?.id || null;

  applyAppTheme(state.settings.theme);
  applyReaderAppearance();
  syncOpsDrawerUi();
  $('sandbox-raw-input').value = SANDBOX_SAMPLE_TEXT;

  // Auto-start local direct receiver by default (versioned switch localReceiverAutoStartV2)
  const shouldAutoStartReceiver = state.settings.localReceiverAutoStartV2 !== false;
  if (window.AndroidBridge && typeof window.AndroidBridge.startReceiver === 'function') {
    const alreadyRunning = typeof window.AndroidBridge.isReceiverRunning === 'function'
      && Boolean(window.AndroidBridge.isReceiverRunning());
    if (shouldAutoStartReceiver) {
      receiverOnline = alreadyRunning ? true : Boolean(window.AndroidBridge.startReceiver(9527));
    } else {
      if (alreadyRunning && typeof window.AndroidBridge.stopReceiver === 'function') {
        window.AndroidBridge.stopReceiver();
      }
      receiverOnline = false;
    }
  } else {
    receiverOnline = shouldAutoStartReceiver;
    // In Web Preview mode, check if compiled APK download endpoint is served
    fetch('/downloads/st-vault-v1.0.0.apk', { method: 'HEAD' })
      .then(r => {
        if (r.ok && $('preview-download-card')) {
          $('preview-download-card').style.display = 'block';
        }
      })
      .catch(() => {});
  }

  renderFolderChips();
  renderArchiveList();
  renderReader();
  updateReceiverUi();

  // Main nav buttons
  document.querySelectorAll('.side-rail .nav-btn[data-target]').forEach(btn => {
    btn.addEventListener('click', () => switchMainView(btn.dataset.target));
  });

  $('btn-goto-backup').addEventListener('click', () => switchMainView('view-sync'));

  $('btn-theme-toggle').addEventListener('click', async () => {
    const targetTheme = state.settings.theme === 'dark' ? 'light' : 'dark';
    const boundId = targetTheme === 'light'
      ? (state.settings.defaultLightPresetId || '')
      : (state.settings.defaultDarkPresetId || '');
    if (boundId && getAppearancePresets().some(p => p.id === boundId)) {
      await applyAppearancePresetById(boundId, { overrideBaseTheme: targetTheme, showSuccessToast: true, persist: true });
      return;
    }
    applyAppTheme(targetTheme);
    await saveVaultState(state);
  });

  $('modal-close-btn').addEventListener('click', closeModal);
  $('modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('modal-backdrop')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.getElementById('stacked-confirm-backdrop')) return;
    if ($('modal-backdrop').classList.contains('open')) {
      closeModal();
    }
  });

  // Mobile Back button in Library
  $('btn-mobile-back').addEventListener('click', () => {
    $('view-library').setAttribute('data-mobile-detail', 'false');
  });

  // Collapsible Reader Operations Drawer
  $('btn-toggle-ops-drawer').addEventListener('click', async () => {
    state.settings.opsCollapsed = !isOpsDrawerCollapsed();
    syncOpsDrawerUi();
    await saveVaultState(state);
  });

  // Fullscreen Immersive Reading Mode
  $('btn-enter-immersive').addEventListener('click', () => {
    setImmersiveMode(true);
    showToast('已进入全屏沉浸阅读，轻点正文中部可隐藏/呼出角标与按钮');
  });

  $('btn-exit-immersive').addEventListener('click', () => {
    setImmersiveMode(false);
  });

  // True immersive chrome toggle: tap middle of prose card (ignore buttons/links/selection/iframe/cards)
  let immTapDown = null;
  const isInteractiveOrCardPath = (e) => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    for (const node of path) {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = node.tagName;
      if (
        tag === 'IFRAME' || tag === 'DETAILS' ||
        tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SELECT' ||
        tag === 'TEXTAREA' || tag === 'LABEL' || tag === 'SUMMARY' || tag === 'VIDEO' ||
        tag === 'AUDIO'
      ) {
        return true;
      }
      if (
        node.getAttribute &&
        (node.getAttribute('role') === 'button' ||
          node.hasAttribute('data-act') ||
          node.hasAttribute('data-st-sandbox-card') ||
          node.hasAttribute('data-st-card'))
      ) {
        return true;
      }
      if (
        node.classList &&
        (node.classList.contains('st-card-iframe') ||
          node.classList.contains('st-card-collapsed') ||
          node.classList.contains('floor-controls') ||
          node.classList.contains('swipe-nav') ||
          node.classList.contains('floor-jumper-widget') ||
          node.classList.contains('reader-floating-dock') ||
          node.classList.contains('dock-btn') ||
          node.classList.contains('immersive-exit-fab'))
      ) {
        return true;
      }
    }
    return false;
  };

  window.addEventListener('blur', () => {
    immTapDown = null;
  });

  const readerScrollEl = $('reader-scroll-container') || $('reader-scroll');
  if (readerScrollEl) {
    readerScrollEl.addEventListener('pointerdown', (e) => {
      if (!document.body.classList.contains('immersive-reading')) {
        immTapDown = null;
        return;
      }
      if (e.button !== undefined && e.button !== 0) {
        immTapDown = null;
        return;
      }
      if (isInteractiveOrCardPath(e)) {
        immTapDown = null;
        return;
      }
      immTapDown = { x: e.clientX, y: e.clientY, t: Date.now() };
    }, { passive: true });

    readerScrollEl.addEventListener('pointerup', (e) => {
      if (!immTapDown || !document.body.classList.contains('immersive-reading')) {
        immTapDown = null;
        return;
      }
      const dx = Math.abs(e.clientX - immTapDown.x);
      const dy = Math.abs(e.clientY - immTapDown.y);
      const dt = Date.now() - immTapDown.t;
      immTapDown = null;
      if (dx > 12 || dy > 12 || dt > 380) return;

      // Skip if user has active text selection
      const sel = window.getSelection ? String(window.getSelection() || '').trim() : '';
      if (sel.length > 0) return;

      // Require tap inside the middle zone of the viewport
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      if (e.clientY < vh * 0.2 || e.clientY > vh * 0.8) return;
      if (e.clientX < vw * 0.12 || e.clientX > vw * 0.88) return;

      if (isInteractiveOrCardPath(e)) return;

      // Inspect full composedPath (including inside Shadow DOM!)
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      let insideFloorCard = false;
      for (const node of path) {
        if (!node || node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.classList && node.classList.contains('floor-card')) {
          insideFloorCard = true;
          break;
        }
      }
      if (!insideFloorCard) return;

      const hidden = document.body.classList.toggle('immersive-chrome-hidden');
      if (hidden) {
        const widget = $('floor-jumper-widget');
        if (widget) widget.classList.remove('expanded');
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('immersive-reading')) {
      setImmersiveMode(false);
    }
  });

  // Font Size & Visual Appearance controls
  $('btn-font-smaller').addEventListener('click', async () => {
    applyReaderFontSize((getReaderStyle().fontSize || 16) - 1);
    await saveVaultState(state);
  });

  $('btn-font-larger').addEventListener('click', async () => {
    applyReaderFontSize((getReaderStyle().fontSize || 16) + 1);
    await saveVaultState(state);
  });

  $('btn-reader-appearance')?.addEventListener('click', openReaderAppearanceModal);
  $('btn-css-open-appearance')?.addEventListener('click', openReaderAppearanceModal);

  // Search input
  $('search-archives-input').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    renderArchiveList();
  });

  // Library header actions
  $('btn-new-archive').addEventListener('click', openNewArchiveModal);
  $('btn-quick-import').addEventListener('click', () => $('file-input-archive').click());
  $('btn-import-single-file').addEventListener('click', () => $('file-input-archive').click());
  $('btn-back-to-chars').addEventListener('click', () => {
    selectedCharacterId = null;
    renderArchiveList();
  });
  $('btn-edit-char-note')?.addEventListener('click', () => {
    const ch = selectedCharacterId ? getCharacterById(selectedCharacterId) : null;
    if (ch) openEditCharacterNoteModal(ch);
  });
  $('btn-new-char-group').addEventListener('click', () => {
    const ch = selectedCharacterId ? getCharacterById(selectedCharacterId) : null;
    if (ch) openNewCharGroupModal(ch);
  });

  // Reader toolbar actions
  $('btn-quick-regex-drawer').addEventListener('click', () => {
    openQuickActiveRegexModal(null);
  });

  // In-page search controls
  $('btn-toggle-inpage-search').addEventListener('click', () => {
    if (inPageSearchOpen) closeInPageSearch();
    else openInPageSearch();
  });

  $('btn-inpage-close').addEventListener('click', closeInPageSearch);

  $('inpage-search-input').addEventListener('input', (e) => {
    inPageSearchQuery = e.target.value;
    inPageActiveIdx = 0;
    renderReader();
    if (inPageMatchMarks.length > 0) {
      activateInPageMatch(0, { scroll: true });
    }
  });

  $('inpage-search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (inPageMatchMarks.length > 0) {
        activateInPageMatch(inPageActiveIdx + (e.shiftKey ? -1 : 1));
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeInPageSearch();
    }
  });

  $('btn-inpage-prev').addEventListener('click', () => {
    if (inPageMatchMarks.length > 0) activateInPageMatch(inPageActiveIdx - 1);
  });

  $('btn-inpage-next').addEventListener('click', () => {
    if (inPageMatchMarks.length > 0) activateInPageMatch(inPageActiveIdx + 1);
  });

  // Collapsible floor jumper controls
  $('btn-jumper-toggle').addEventListener('click', () => {
    jumperExpanded = !jumperExpanded;
    syncFloorJumperUi(getCurrentArchive()?.messages?.length || 0);
  });

  $('btn-jumper-close').addEventListener('click', () => {
    jumperExpanded = false;
    syncFloorJumperUi(getCurrentArchive()?.messages?.length || 0);
  });

  const btnJumperCopy = $('btn-jumper-copy');
  if (btnJumperCopy) {
    btnJumperCopy.addEventListener('click', () => {
      copyFloorByNumber(currentVisibleFloor);
    });
  }

  $('btn-floor-prev').addEventListener('click', () => {
    jumpToFloor(currentVisibleFloor - 1, { instant: true });
  });

  $('btn-floor-next').addEventListener('click', () => {
    jumpToFloor(currentVisibleFloor + 1, { instant: true });
  });

  const sliderEl = $('floor-jumper-slider');
  const sliderWrap = $('floor-jumper-slider-wrap');
  let sliderDragRaf = 0;
  let pendingSliderPct = 0;

  const startSliderDrag = () => {
    isDraggingFloorSlider = true;
    if (sliderWrap) sliderWrap.classList.add('dragging');
    updateDragBadgeUi(sliderEl.value);
  };
  const endSliderDrag = () => {
    isDraggingFloorSlider = false;
    if (sliderWrap) sliderWrap.classList.remove('dragging');
  };

  sliderEl.addEventListener('pointerdown', startSliderDrag);
  sliderEl.addEventListener('touchstart', startSliderDrag, { passive: true });
  sliderEl.addEventListener('pointerup', endSliderDrag);
  sliderEl.addEventListener('pointercancel', endSliderDrag);
  sliderEl.addEventListener('touchend', endSliderDrag);
  sliderEl.addEventListener('change', endSliderDrag);

  sliderEl.addEventListener('input', (e) => {
    pendingSliderPct = Number(e.target.value);
    isDraggingFloorSlider = true;
    if (sliderWrap) sliderWrap.classList.add('dragging');
    updateDragBadgeUi(pendingSliderPct);
    if (!sliderDragRaf) {
      sliderDragRaf = requestAnimationFrame(() => {
        sliderDragRaf = 0;
        scrollCurrentFloorByPercent(pendingSliderPct);
      });
    }
  });

  $('btn-toggle-surface').addEventListener('click', async () => {
    state.settings.surfaceEnabled = !state.settings.surfaceEnabled;
    await saveVaultState(state);
    renderReader();
    showToast(state.settings.surfaceEnabled ? '已开启表面正则渲染' : '已关闭表面正则（显示底层原文）');
  });

  $('btn-run-direct').addEventListener('click', () => {
    const arch = getCurrentArchive();
    if (!arch) return;
    const directRules = getRunnableRulesForArchive(arch).filter(r => r.enabled && r.mode === 'direct');
    if (directRules.length === 0) {
      showToast('没有已启用的【直接处理】规则，请先前往「正则」页启用');
      return;
    }

    openModal({
      title: '确认执行【直接处理】正则？',
      bodyHtml: `
        <p style="margin-top:0; font-size:13.5px; color:var(--text-secondary);">
          即将对「<strong>${escapeHtml(arch.title)}</strong>」的全部 ${arch.messages.length} 层楼（含重 Roll 分支）运行以下 <strong>${directRules.length}</strong> 条直接处理规则，<strong>直接改写储存原文</strong>：
        </p>
        <ul style="font-size:13px; padding-left:20px;">
          ${directRules.map(r => `<li><strong>${escapeHtml(r.name)}</strong> <code>${escapeHtml(r.findRegex)}</code></li>`).join('')}
        </ul>
      `,
      footerButtons: [
        { label: '取消', onClick: closeModal },
        {
          label: '确认永久处理',
          className: 'btn-primary',
          onClick: async () => {
            const count = runDirectRegexOnArchive(arch);
            await saveVaultState(state);
            closeModal();
            renderArchiveList();
            renderReader();
            showToast(`直接处理完成，共清洗修改了 ${count} 层楼`);
          },
        },
      ],
    });
  });

  $('btn-toggle-viewmode').addEventListener('click', async () => {
    state.settings.viewMode = state.settings.viewMode === 'novel' ? 'floor' : 'novel';
    await saveVaultState(state);
    renderReader();
  });

  $('btn-toggle-frontend-cards')?.addEventListener('click', async () => {
    const nextOn = !(state.settings.frontendCardRenderEnabled !== false);
    state.settings.frontendCardRenderEnabled = nextOn;
    await saveVaultState(state);
    renderReader();
    updateSandboxPreview();
    showToast(nextOn ? '已开启前端卡片渲染（独立沙盒 iframe）' : '已关闭前端卡片渲染（前端代码自动折叠）');
  });

  const cotToggleBtn = $('btn-toggle-cot-fold');
  if (cotToggleBtn) {
    cotToggleBtn.addEventListener('click', async () => {
      const nextOn = !(state.settings.cotFoldEnabled !== false);
      state.settings.cotFoldEnabled = nextOn;
      await saveVaultState(state);
      renderReader();
      updateSandboxPreview();
      showToast(nextOn ? '已开启自动收纳思维链' : '已关闭自动收纳思维链');
    });
  }

  const manageCotBtn = $('btn-manage-cot-rules');
  if (manageCotBtn) {
    manageCotBtn.addEventListener('click', openCotRulesModal);
  }

  $('btn-doc-settings').addEventListener('click', () => {
    openArchiveSettingsModal(getCurrentArchive());
  });

  $('btn-add-floor').addEventListener('click', async () => {
    const arch = getCurrentArchive();
    if (!arch) return;
    const newFloor = {
      id: 'm_' + Date.now(),
      name: arch.charName || '角色',
      is_user: false,
      send_date: new Date().toLocaleString('zh-CN'),
      swipe_id: 0,
      swipes: [''],
      mes: '',
    };
    arch.messages.push(newFloor);
    arch.updatedAt = Date.now();
    await saveVaultState(state);
    renderArchiveList();
    renderReader();
    openEditFloorModal(arch, newFloor, arch.messages.length - 1);
  });

  $('reader-css-select').addEventListener('change', async (e) => {
    const arch = getCurrentArchive();
    if (arch) {
      arch.cssThemeId = e.target.value;
      await saveVaultState(state);
      renderReader();
    }
  });

  // Infinite scroll for huge chat logs + live floor jumper sync
  let floorScrollRaf = 0;
  $('reader-scroll-container').addEventListener('scroll', (e) => {
    const el = e.target;
    const arch = getCurrentArchive();
    if (!arch) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) {
      if (renderedFloorLimit < arch.messages.length) {
        renderedFloorLimit += 60;
        renderReader();
      }
    }
    if (!floorScrollRaf) {
      floorScrollRaf = requestAnimationFrame(() => {
        floorScrollRaf = 0;
        detectVisibleFloorOnScroll();
      });
    }
  });

  // Regex Studio events (Scope: Global vs Character Local + Regex Groups)
  $('regex-scope-tabs').querySelectorAll('.chip').forEach(tab => {
    tab.addEventListener('click', () => {
      regexBindTab = tab.dataset.bind === 'character' ? 'character' : 'global';
      if (regexBindTab === 'character' && !regexSelectedCharId) {
        regexSelectedCharId = selectedCharacterId || state.characters[0]?.id || null;
      }
      renderRegexList();
      updateSandboxPreview();
    });
  });

  $('regex-char-select').addEventListener('change', (e) => {
    regexSelectedCharId = e.target.value || null;
    renderRegexList();
    updateSandboxPreview();
  });

  const regexManageCotBtn = $('btn-regex-manage-cot-rules');
  if (regexManageCotBtn) {
    regexManageCotBtn.addEventListener('click', openCotRulesModal);
  }
  $('btn-new-regex-group').addEventListener('click', openNewRegexGroupModal);

  $('regex-filter-tabs').querySelectorAll('.chip').forEach(tab => {
    tab.addEventListener('click', () => {
      $('regex-filter-tabs').querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
      tab.classList.add('active');
      regexTabFilter = tab.dataset.filter;
      renderRegexList();
    });
  });

  $('btn-new-regex').addEventListener('click', () => openRegexEditModal(null));
  $('btn-import-st-regex').addEventListener('click', () => $('file-input-st-regex').click());
  $('btn-export-regex').addEventListener('click', () => {
    const { bindType, characterId } = getActiveRegexContext();
    const list = bindType === 'character' && characterId
      ? getCharacterLocalRules(characterId)
      : getGlobalRegexRules();
    const suffix = bindType === 'character' && characterId
      ? (getCharacterById(characterId)?.name || 'character').replace(/[\\/:*?"<>|]/g, '_')
      : 'global';
    downloadTextFile(`st-vault-regex-${suffix}.json`, JSON.stringify(list, null, 2));
    showToast(`已导出当前${bindType === 'character' ? '角色局部' : '全局'}正则 (${list.length} 条)`);
  });

  $('sandbox-raw-input').addEventListener('input', updateSandboxPreview);
  $('btn-reset-sandbox').addEventListener('click', () => {
    $('sandbox-raw-input').value = SANDBOX_SAMPLE_TEXT;
    updateSandboxPreview();
  });

  // CSS Studio events
  $('css-theme-selector').addEventListener('change', (e) => {
    state.settings.defaultCssThemeId = e.target.value;
    saveVaultState(state);
    renderCssStudio();
  });

  $('btn-save-css-theme').addEventListener('click', async () => {
    const selId = $('css-theme-selector').value;
    const theme = state.cssThemes.find(t => t.id === selId);
    if (!theme) return;
    theme.name = $('css-theme-name-input').value.trim() || theme.name;
    theme.css = $('css-code-editor').value;
    state.settings.defaultCssThemeId = theme.id;
    await saveVaultState(state);
    renderCssStudio();
    showToast('CSS 渲染方案已保存并设为默认');
  });

  $('btn-new-css-theme').addEventListener('click', async () => {
    const newTheme = {
      id: 'css_' + Date.now(),
      name: '自定义 CSS 方案 ' + (state.cssThemes.length + 1),
      css: `.st-msg {\n  line-height: 1.75;\n}\n.st-quote {\n  color: #f0a868;\n}\n`,
    };
    state.cssThemes.push(newTheme);
    state.settings.defaultCssThemeId = newTheme.id;
    await saveVaultState(state);
    renderCssStudio();
    showToast('已新建 CSS 方案');
  });

  $('btn-delete-css-theme').addEventListener('click', () => {
    if (state.cssThemes.length <= 1) {
      showToast('至少需要保留一套 CSS 方案');
      return;
    }
    const selId = $('css-theme-selector').value;
    const themeObj = state.cssThemes.find(t => t.id === selId);
    const themeName = themeObj?.name || '该 CSS 方案';
    openDangerConfirmModal({
      title: '确认删除 CSS 方案？',
      message: `确认删除 CSS 方案「${themeName}」吗？删除后无法恢复。`,
      confirmLabel: '确认删除方案',
      onConfirm: async () => {
        state.cssThemes = state.cssThemes.filter(t => t.id !== selId);
        state.settings.defaultCssThemeId = state.cssThemes[0].id;
        await saveVaultState(state);
        renderCssStudio();
        renderReader();
        showToast(`已删除 CSS 方案「${themeName}」`);
      },
    });
  });

  // Mobile APK & Extension System Share Buttons
  $('btn-share-apk').addEventListener('click', () => {
    shareStaticDownloadViaSystem(
      '/downloads/st-vault-v1.0.0.apk',
      'st-vault-v1.0.0.apk',
      'application/vnd.android.package-archive'
    );
  });

  $('btn-share-ext').addEventListener('click', () => {
    shareStaticDownloadViaSystem(
      '/downloads/st-vault-exporter-extension.zip',
      'st-vault-exporter-extension.zip',
      'application/zip'
    );
  });

  // Sync & Backup events
  $('btn-toggle-receiver').addEventListener('click', async () => {
    if (window.AndroidBridge && typeof window.AndroidBridge.startReceiver === 'function') {
      if (!receiverOnline) {
        receiverOnline = Boolean(window.AndroidBridge.startReceiver(9527));
        state.settings.localReceiverAutoStartV2 = receiverOnline;
        showToast(receiverOnline ? '本地接收端已启动 (127.0.0.1:9527)' : '端口启动失败');
      } else {
        window.AndroidBridge.stopReceiver();
        receiverOnline = false;
        state.settings.localReceiverAutoStartV2 = false;
        showToast('已关闭本地接收端（下次启动将保持关闭）');
      }
    } else {
      receiverOnline = !receiverOnline;
      state.settings.localReceiverAutoStartV2 = receiverOnline;
      showToast(
        receiverOnline
          ? '预览接收状态已开启（安卓 APK 内将真实监听 127.0.0.1:9527）'
          : '已手动关闭本地接收状态（下次启动将保持关闭）'
      );
    }
    await saveVaultState(state);
    updateReceiverUi();
  });

  $('btn-simulate-st-push').addEventListener('click', async () => {
    const mockPayload = {
      type: 'st_vault_package',
      version: 2,
      exportedAt: new Date().toISOString(),
      title: '酒馆一键直传 · 午夜列车档案',
      targetCharacter: {
        name: '伊芙琳',
        avatar: '',
      },
      targetGroup: null,
      userName: state.settings.fallbackUserName || '旅人',
      selectedFloors: [1, 2],
      characterRegex: [
        {
          scriptName: '列车车票标签转卡片',
          findRegex: '/\\[车票[:：]([^|\\]]+)\\|座位[:：]([^\\]]+)\\]/g',
          replaceString: '<div class="st-status-card"><div class="st-status-item"><span class="k">车次区间</span><span class="v">$1</span></div><div class="st-status-item"><span class="k">车厢席位</span><span class="v">$2</span></div></div>',
          placement: [2],
          markdownOnly: true,
        },
      ],
      messages: [
        {
          name: '伊芙琳',
          is_user: false,
          send_date: new Date().toLocaleTimeString('zh-CN'),
          mes: `<thinking>\n测试从酒馆扩展直传过来的对话，仅附带当前角色卡的局部正则。\n</thinking>\n*列车穿过长长的雪山隧道，车厢顶灯闪烁了两下。{{char}}将一张烫金的旧车票推过桌面。*\n\n“拿好，{{user}}。过了这一站，这段记录就不会留在外面的时间线里了。”\n\n[车票：北境特快 09 号 |座位：3 车厢 12A]`,
        },
        {
          name: state.settings.fallbackUserName || '旅人',
          is_user: true,
          send_date: new Date().toLocaleTimeString('zh-CN'),
          mes: `*接过车票收进大衣内袋。*\n\n“正合我意，这下再也不用担心手机剪贴板装不下了。”`,
        },
      ],
    };
    await window.__onNativeStArchivePush(JSON.stringify(mockPayload));
    switchMainView('view-library');
    $('view-library').setAttribute('data-mobile-detail', 'true');
  });

  $('chk-auto-direct-on-import').addEventListener('change', async (e) => {
    state.settings.autoDirectOnImport = e.target.checked;
    await saveVaultState(state);
  });

  $('import-default-folder').addEventListener('change', async (e) => {
    state.settings.defaultImportFolder = e.target.value.trim() || DEFAULT_GROUP_NAME;
    await saveVaultState(state);
  });

  $('import-fallback-user').addEventListener('change', async (e) => {
    state.settings.fallbackUserName = e.target.value.trim() || 'User';
    await saveVaultState(state);
  });

  // File Input: Single/Multi Archive (.stbox / .jsonl / .txt)
  $('file-input-archive').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    for (const file of files) {
      try {
        const text = await file.text();
        const bundle = parseArchiveFromContent(text, file.name, {
          defaultGroup: state.settings.defaultImportFolder,
          fallbackUser: state.settings.fallbackUserName,
        });
        await ingestNewArchiveObject(bundle);
        switchMainView('view-library');
        $('view-library').setAttribute('data-mobile-detail', 'true');
      } catch (err) {
        showToast(`导入 ${file.name} 失败: ${err.message}`);
      }
    }
    e.target.value = '';
  });

  // File Input: SillyTavern Regex JSON (imports into currently selected Global or Character Local scope)
  $('file-input-st-regex').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    const { bindType, characterId } = getActiveRegexContext();
    if (bindType === 'character' && !characterId) {
      showToast('请先选择或创建角色，再导入角色局部正则');
      e.target.value = '';
      return;
    }

    let added = 0;
    for (const file of files) {
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.regex_scripts)
            ? parsed.regex_scripts
            : Array.isArray(parsed?.regexScripts)
              ? parsed.regexScripts
              : Array.isArray(parsed?.extensions?.regex_scripts)
                ? parsed.extensions.regex_scripts
                : [parsed];
        if (bindType === 'character') {
          added += mergeCharacterRegexRules(state, characterId, list);
        } else {
          added += mergeGlobalRegexRules(state, list);
        }
      } catch (err) {
        showToast(`解析正则文件 ${file.name} 失败`);
      }
    }
    if (added > 0) {
      await saveVaultState(state);
      renderRegexList();
      renderArchiveList();
      renderReader();
      updateSandboxPreview();
      showToast(`成功导入 ${added} 条${bindType === 'character' ? '角色局部' : '全局'}正则规则`);
    }
    e.target.value = '';
  });

  // Full Migration Export (Messages + Regex + CSS + Settings)
  $('btn-export-all-vault').addEventListener('click', async () => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const jsonStr = JSON.stringify(buildFullBackupObject(), null, 2);
    await downloadTextFile(`st-vault-all-data-${stamp}.stvault.json`, jsonStr);
    showToast('已触发导出全部数据（消息 + 正则 + CSS + 本地设置）');
  });

  // Mobile System Share Export for Full Backup
  $('btn-share-all-vault').addEventListener('click', async () => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const filename = `st-vault-all-data-${stamp}.json`;
    const jsonStr = JSON.stringify(buildFullBackupObject(), null, 2);
    try {
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const res = await shareBlobViaSystemSheet(filename, blob, 'application/json');
      if (!res.shared) {
        await downloadTextFile(filename, jsonStr);
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        await downloadTextFile(filename, jsonStr);
      }
    }
  });

  // Config-Only Export (All Regex + All CSS + Settings, excluding chat logs)
  $('btn-export-config-only').addEventListener('click', async () => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const jsonStr = JSON.stringify(buildConfigOnlyBackupObject(), null, 2);
    await downloadTextFile(`st-vault-configs-${stamp}.json`, jsonStr);
    showToast('已导出本地配置包（全部正则 + CSS 方案 + 阅读设置）');
  });

  // Copy/Paste Backup Code Modal (Zero-download migration guarantee)
  $('btn-text-backup-modal').addEventListener('click', openTextBackupModal);

  $('btn-import-merge-vault').addEventListener('click', () => {
    vaultImportMode = 'merge';
    $('file-input-full-vault').click();
  });

  $('btn-import-replace-vault').addEventListener('click', () => {
    vaultImportMode = 'replace';
    $('file-input-full-vault').click();
  });

  $('file-input-full-vault').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (vaultImportMode === 'replace') {
        openDangerConfirmModal({
          title: '确认覆盖还原全部数据？',
          message: `即将使用备份文件「${file.name}」完全覆盖当前所有数据（现有 ${state.archives.length} 篇归档、${state.regexRules.length} 条正则与本地配置将被替换），此操作无法撤销！`,
          confirmLabel: '确认覆盖还原',
          onConfirm: async () => {
            try {
              await applyParsedBackupObject(parsed, 'replace');
            } catch (err) {
              showToast('覆盖还原失败: ' + err.message);
            }
          },
        });
      } else {
        await applyParsedBackupObject(parsed, 'merge');
      }
    } catch (err) {
      showToast('读取备份文件失败: ' + err.message);
    }
  });
}

initApp();
