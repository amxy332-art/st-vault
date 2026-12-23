/* ==========================================================================
   ST Vault — Persistence Layer (Schema v2 + v1 Auto-Migration),
   3-Level Archive Hierarchy (Character > Group > Archive),
   Global/Character Regex + Regex Groups, & v2 Importers / Full-Vault Backup
   ========================================================================== */

import { DEFAULT_REGEX_RULES, DEFAULT_CSS_THEMES, createSampleArchive } from './presets.js';
import { normalizeImportedRegexRules, isPromptOnlyRule } from './engine.js';

export const DEFAULT_GROUP_NAME = '默认分组';

const DB_NAME = 'st_vault_indexeddb';
const STORE_NAME = 'kv_store';
const STATE_KEY = 'vault_state_v1';
const READER_BG_KEY = 'reader_bg_image_v1';
const BG_IMAGES_META_KEY = 'reader_bg_images_meta_v1';
const BG_IMAGE_DATA_PREFIX = 'reader_bg_image_data_v1:';
const CUSTOM_FONTS_META_KEY = 'custom_fonts_meta_v1';
const CUSTOM_FONT_DATA_PREFIX = 'custom_font_data_v1:';

function genId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function normKey(name) {
  return String(name || '').trim().toLowerCase();
}

function isPlainNonEmptyObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0;
}

function cloneVariablesObject(val) {
  if (!isPlainNonEmptyObject(val)) return null;
  try {
    const cloned = JSON.parse(JSON.stringify(val));
    return isPlainNonEmptyObject(cloned) ? cloned : null;
  } catch (_) {
    return null;
  }
}

function cloneSwipeVariablesArray(rawArr, swipesLength = 0) {
  if (!Array.isArray(rawArr) || rawArr.length === 0) return null;
  const targetLen = Math.max(
    rawArr.length,
    typeof swipesLength === 'number' && Number.isInteger(swipesLength) && swipesLength > 0 ? swipesLength : 0
  );
  let hasNonEmpty = false;
  const out = new Array(targetLen);
  for (let i = 0; i < targetLen; i++) {
    const cloned = i < rawArr.length ? cloneVariablesObject(rawArr[i]) : null;
    if (cloned) hasNonEmpty = true;
    out[i] = cloned;
  }
  return hasNonEmpty ? out : null;
}

function cloneSwipeInfoArray(rawInfo, swipesLength = 0) {
  if (!Array.isArray(rawInfo) || rawInfo.length === 0) return null;
  const targetLen = Math.max(
    rawInfo.length,
    typeof swipesLength === 'number' && Number.isInteger(swipesLength) && swipesLength > 0 ? swipesLength : 0
  );
  const out = new Array(targetLen);
  for (let i = 0; i < targetLen; i++) {
    const entry = i < rawInfo.length ? rawInfo[i] : null;
    if (entry && typeof entry === 'object') {
      try {
        out[i] = JSON.parse(JSON.stringify(entry));
      } catch (_) {
        out[i] = null;
      }
    } else {
      out[i] = entry ?? null;
    }
  }
  return out;
}

function resolveMessageVariables(rawVars, swipeId = 0) {
  if (!rawVars || typeof rawVars !== 'object') return null;
  if (Array.isArray(rawVars)) {
    const idx = typeof swipeId === 'number' && Number.isInteger(swipeId) && swipeId >= 0 ? swipeId : 0;
    const primary = cloneVariablesObject(rawVars[idx]);
    if (primary) return primary;
    for (let i = rawVars.length - 1; i >= 0; i--) {
      const fallback = cloneVariablesObject(rawVars[i]);
      if (fallback) return fallback;
    }
    return null;
  }
  return cloneVariablesObject(rawVars);
}

/**
 * Resolve active MVU variables for a floor at its current swipe_id:
 * Priority: swipe_variables[swipe_id] -> variables -> chat_variables.
 */
export function resolveActiveFloorVariables(floor, chatVariables = null) {
  if (floor && typeof floor === 'object') {
    const swipesLen = Array.isArray(floor.swipes) ? floor.swipes.length : 0;
    const rawIdx = typeof floor.swipe_id === 'number' && Number.isInteger(floor.swipe_id) ? floor.swipe_id : 0;
    const swipeIdx = swipesLen > 0 ? Math.min(Math.max(0, rawIdx), swipesLen - 1) : Math.max(0, rawIdx);
    if (Array.isArray(floor.swipe_variables)) {
      const fromSwipe = cloneVariablesObject(floor.swipe_variables[swipeIdx]);
      if (fromSwipe) return fromSwipe;
    }
    const fromFloor = cloneVariablesObject(floor.variables);
    if (fromFloor) return fromFloor;
  }
  return cloneVariablesObject(chatVariables);
}

/**
 * Remove a single swipe page from a multi-swipe floor while keeping `swipe_info`,
 * `swipe_variables`, `swipe_id`, `mes`, and active `variables` strictly synchronized.
 */
export function deleteFloorSwipeAt(floor, targetSwipeIdx = null) {
  if (!floor || !Array.isArray(floor.swipes) || floor.swipes.length <= 1) {
    return null;
  }
  const oldLen = floor.swipes.length;
  const oldIdx = (typeof targetSwipeIdx === 'number' && Number.isInteger(targetSwipeIdx))
    ? Math.min(Math.max(0, targetSwipeIdx), oldLen - 1)
    : Math.min(Math.max(0, Number(floor.swipe_id) || 0), oldLen - 1);

  floor.swipes.splice(oldIdx, 1);

  if (Array.isArray(floor.swipe_info) && floor.swipe_info.length === oldLen) {
    floor.swipe_info.splice(oldIdx, 1);
  }
  if (Array.isArray(floor.swipe_variables) && floor.swipe_variables.length === oldLen) {
    floor.swipe_variables.splice(oldIdx, 1);
  } else if (Array.isArray(floor.swipe_variables) && oldIdx < floor.swipe_variables.length) {
    floor.swipe_variables.splice(oldIdx, 1);
  }

  const nextIdx = Math.min(oldIdx, floor.swipes.length - 1);
  floor.swipe_id = nextIdx;
  floor.mes = floor.swipes[nextIdx] ?? '';

  if (Array.isArray(floor.swipe_variables)) {
    const nextVars = cloneVariablesObject(floor.swipe_variables[nextIdx]);
    if (nextVars) {
      floor.variables = nextVars;
    } else {
      delete floor.variables;
    }
  }

  return {
    removedIndex: oldIdx,
    nextSwipeId: nextIdx,
    remainingSwipes: floor.swipes.length,
  };
}

function createDefaultGroup(charId) {
  return {
    id: `grp_def_${charId}`,
    name: DEFAULT_GROUP_NAME,
    isDefault: true,
    order: 0,
  };
}

function normalizeCharacter(charObj) {
  const id = charObj?.id || genId('char');
  const name = String(charObj?.name || '未命名角色').trim() || '未命名角色';
  const rawGroups = Array.isArray(charObj?.groups) ? charObj.groups : [];
  const groups = [];
  let defaultGroup = null;

  for (let i = 0; i < rawGroups.length; i++) {
    const g = rawGroups[i];
    if (!g || typeof g !== 'object') continue;
    const isDef = Boolean(g.isDefault) || g.id === charObj?.defaultGroupId;
    const item = {
      id: g.id || (isDef ? `grp_def_${id}` : genId('grp')),
      name: isDef ? DEFAULT_GROUP_NAME : (String(g.name || '未命名分组').trim() || '未命名分组'),
      isDefault: isDef,
      order: typeof g.order === 'number' ? g.order : i,
    };
    if (isDef && !defaultGroup) {
      defaultGroup = item;
    } else if (!isDef) {
      groups.push(item);
    }
  }

  if (!defaultGroup) {
    defaultGroup = createDefaultGroup(id);
  }
  defaultGroup.order = 0;

  const sortedCustom = groups
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((g, idx) => ({ ...g, isDefault: false, order: idx + 1 }));

  const pinned = Boolean(charObj?.pinned);
  const pinnedAt = pinned
    ? (typeof charObj?.pinnedAt === 'number' && charObj.pinnedAt > 0 ? charObj.pinnedAt : Date.now())
    : 0;

  return {
    id,
    name,
    note: typeof charObj?.note === 'string' ? charObj.note.trim() : '',
    pinned,
    pinnedAt,
    defaultGroupId: defaultGroup.id,
    groups: [defaultGroup, ...sortedCustom],
    createdAt: charObj?.createdAt || Date.now(),
    updatedAt: charObj?.updatedAt || Date.now(),
  };
}

export const DEFAULT_READER_STYLE = {
  bgColor: '',          // '' = follow theme default (warm paper / night slate-blue)
  paperTexture: true,   // subtle paper grain texture
  hasBgImage: false,    // whether a custom local background image is active
  bgImageId: '',        // decoupled IndexedDB asset ID (never raw base64 in presets)
  bgBrightness: 100,    // 15..150 (%) — applied ONLY to independent background layer
  bgBlur: 0,            // 0..24 (px) — applied ONLY to independent background layer
  textColor: '',        // '' = follow theme ink default
  quoteColor: '',       // '' = follow theme crimson/brick default
  dialogueColorEnabled: false, // independent Chinese quote pair coloring toggle
  dialogueColor: '',    // '' = follow quote/theme accent when enabled
  fontFamily: 'serif',  // 'serif' | 'sans' | 'system' | 'custom:<id>'
  fontSize: 16,         // 12..26 px
  fontWeight: 400,      // 300..700
  lineHeight: 1.85,     // 1.4..2.4
  paraSpacing: 0.95,    // 0.3..2.0 em
  pagePaddingX: 16,     // 4..48 px
};

export function normalizeAppearancePreset(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : genId('preset');
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 48) : '未命名搭配';
  const baseTheme = raw.baseTheme === 'dark' ? 'dark' : 'light';
  const rawBgImageId = typeof raw.bgImageId === 'string' ? raw.bgImageId.trim() : '';
  const rawMode = raw.bgMode;
  const bgMode = (rawMode === 'image' || rawMode === 'solid' || rawMode === 'paper')
    ? rawMode
    : (rawBgImageId ? 'image' : (raw.paperTexture === false ? 'solid' : 'paper'));
  const rawWeight = Number(raw.fontWeight);
  const fontWeight = Math.min(700, Math.max(300, Math.round((Number.isFinite(rawWeight) ? rawWeight : 400) / 100) * 100));
  const rawBright = Number(raw.bgBrightness);
  const rawBlur = Number(raw.bgBlur);
  const rawPad = Number(raw.pagePaddingX);
  return {
    id,
    name,
    baseTheme,
    bgMode,
    bgColor: typeof raw.bgColor === 'string' ? raw.bgColor.trim() : '',
    bgImageId: rawBgImageId,
    paperTexture: typeof raw.paperTexture === 'boolean' ? raw.paperTexture : (bgMode === 'paper'),
    bgBrightness: Math.min(150, Math.max(20, Number.isFinite(rawBright) ? rawBright : 100)),
    bgBlur: Math.min(20, Math.max(0, Number.isFinite(rawBlur) ? rawBlur : 0)),
    fontFamily: typeof raw.fontFamily === 'string' && raw.fontFamily.trim() ? raw.fontFamily.trim() : 'serif',
    textColor: typeof raw.textColor === 'string' ? raw.textColor.trim() : '',
    quoteColor: typeof raw.quoteColor === 'string' ? raw.quoteColor.trim() : '',
    dialogueColorEnabled: Boolean(raw.dialogueColorEnabled),
    dialogueColor: typeof raw.dialogueColor === 'string' ? raw.dialogueColor.trim() : '',
    fontSize: Math.min(26, Math.max(12, Number(raw.fontSize) || 16)),
    lineHeight: Math.min(2.4, Math.max(1.4, Number(raw.lineHeight) || 1.85)),
    paraSpacing: Math.min(2.0, Math.max(0.3, Number(raw.paraSpacing) || 0.95)),
    pagePaddingX: Math.min(48, Math.max(4, Number.isFinite(rawPad) ? rawPad : 16)),
    fontWeight,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

export const DEFAULT_COT_RULES = [
  {
    id: 'cot_xml_think',
    name: 'XML <think> 标签',
    enabled: true,
    mode: 'pair',
    startMarker: '<think>',
    endMarker: '</think>',
    allowMissingStart: true,
    regex: '',
    foldTitle: '',
  },
  {
    id: 'cot_xml_thinking',
    name: 'XML <thinking> 标签',
    enabled: true,
    mode: 'pair',
    startMarker: '<thinking>',
    endMarker: '</thinking>',
    allowMissingStart: true,
    regex: '',
    foldTitle: '',
  },
  {
    id: 'cot_xml_thought',
    name: 'XML <thought> 标签',
    enabled: true,
    mode: 'pair',
    startMarker: '<thought>',
    endMarker: '</thought>',
    allowMissingStart: true,
    regex: '',
    foldTitle: '',
  },
  {
    id: 'cot_xml_ant_thinking',
    name: 'XML <antThinking> 标签',
    enabled: true,
    mode: 'pair',
    startMarker: '<antThinking>',
    endMarker: '</antThinking>',
    allowMissingStart: true,
    regex: '',
    foldTitle: '',
  },
  {
    id: 'cot_xml_cot',
    name: 'XML <cot> 标签',
    enabled: true,
    mode: 'pair',
    startMarker: '<cot>',
    endMarker: '</cot>',
    allowMissingStart: true,
    regex: '',
    foldTitle: '',
  },
  {
    id: 'cot_xml_reasoning',
    name: 'XML <reasoning> 标签',
    enabled: true,
    mode: 'pair',
    startMarker: '<reasoning>',
    endMarker: '</reasoning>',
    allowMissingStart: true,
    regex: '',
    foldTitle: '',
  },
  {
    id: 'cot_xml_zh_think',
    name: '中文 <思考> 标签',
    enabled: true,
    mode: 'pair',
    startMarker: '<思考>',
    endMarker: '</思考>',
    allowMissingStart: true,
    regex: '',
    foldTitle: '',
  },
];

export function createDefaultCotRules() {
  return DEFAULT_COT_RULES.map(r => ({ ...r }));
}

export function normalizeCotRule(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = raw.mode === 'regex' ? 'regex' : 'pair';
  const startMarker = typeof raw.startMarker === 'string' ? raw.startMarker : '';
  const endMarker = typeof raw.endMarker === 'string' ? raw.endMarker : '';
  const regex = typeof raw.regex === 'string' ? raw.regex : '';
  const allowMissingStart = mode === 'pair' ? Boolean(raw.allowMissingStart) : false;
  if (mode === 'pair' && !endMarker.trim()) return null;
  if (mode === 'pair' && !allowMissingStart && !startMarker.trim()) return null;
  if (mode === 'regex' && !regex.trim()) return null;

  const fallbackName = mode === 'pair'
    ? `${startMarker || '(开头)'}...${endMarker}`
    : (regex.slice(0, 28) || `自定义正则 ${idx + 1}`);

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : genId('cot'),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : fallbackName,
    enabled: raw.enabled !== false,
    mode,
    startMarker,
    endMarker,
    allowMissingStart,
    regex,
    foldTitle: typeof raw.foldTitle === 'string' ? raw.foldTitle.trim() : '',
  };
}

export function normalizeCotRules(rawRules) {
  if (!Array.isArray(rawRules)) {
    return createDefaultCotRules();
  }
  const seen = new Set();
  const out = [];
  rawRules.forEach((item, idx) => {
    const norm = normalizeCotRule(item, idx);
    if (!norm) return;
    if (seen.has(norm.id)) {
      norm.id = genId('cot');
    }
    seen.add(norm.id);
    out.push(norm);
  });
  return out;
}

/**
 * Resolve SillyTavern native reasoning field for a floor at the active swipe index.
 * Priority: swipe_info[swipeIdx].extra.reasoning -> extra.reasoning -> reasoning.
 */
export function resolveNativeFloorReasoning(floor, swipeIdx = null) {
  if (!floor || typeof floor !== 'object') return '';
  const swipesLen = Array.isArray(floor.swipes) ? floor.swipes.length : 0;
  const rawIdx = (typeof swipeIdx === 'number' && Number.isInteger(swipeIdx))
    ? swipeIdx
    : (typeof floor.swipe_id === 'number' && Number.isInteger(floor.swipe_id) ? floor.swipe_id : 0);
  const idx = swipesLen > 0 ? Math.min(Math.max(0, rawIdx), swipesLen - 1) : Math.max(0, rawIdx);

  if (Array.isArray(floor.swipe_info)) {
    const entry = floor.swipe_info[idx];
    const sr = entry && entry.extra && typeof entry.extra.reasoning === 'string'
      ? entry.extra.reasoning.trim()
      : '';
    if (sr) return sr;
  }
  if (floor.extra && typeof floor.extra.reasoning === 'string' && floor.extra.reasoning.trim()) {
    return floor.extra.reasoning.trim();
  }
  if (typeof floor.reasoning === 'string' && floor.reasoning.trim()) {
    return floor.reasoning.trim();
  }
  return '';
}

function createBaseSettings() {
  return {
    theme: 'light',
    surfaceEnabled: true,
    frontendCardRenderEnabled: true,
    cotFoldEnabled: true,
    cotRules: createDefaultCotRules(),
    localReceiverAutoStartV2: true,
    viewMode: 'floor',
    defaultCssThemeId: 'css_tavern_warm',
    autoDirectOnImport: false,
    defaultImportFolder: DEFAULT_GROUP_NAME,
    fallbackUserName: 'User',
    readerFontSize: 16,
    readerStyle: { ...DEFAULT_READER_STYLE },
    appearancePresets: [],
    activeAppearancePresetId: '',
    defaultLightPresetId: '',
    defaultDarkPresetId: '',
    hideCharacterAvatars: false,
    ungroupedRegexEnabled: {}, // { [scopeKey]: boolean } — non-destructive master switch for ungrouped rules
    opsCollapsed: null, // null = auto (collapsed on mobile, expanded on desktop)
  };
}

function createInitialState() {
  const sample = createSampleArchive();
  return migrateV1ToV2({
    type: 'st_vault_full_backup',
    version: 1,
    settings: createBaseSettings(),
    regexRules: structuredClone(DEFAULT_REGEX_RULES),
    cssThemes: structuredClone(DEFAULT_CSS_THEMES),
    archives: [sample],
  });
}

/* -------------------- Character & Group CRUD Helpers -------------------- */

export function ensureCharacter(state, charName) {
  const cleanName = String(charName || '').trim() || '未命名角色';
  const key = normKey(cleanName);
  let found = (state.characters || []).find(c => normKey(c.name) === key);

  if (!found) {
    const id = genId('char');
    const defGroup = createDefaultGroup(id);
    found = {
      id,
      name: cleanName,
      note: '',
      pinned: false,
      pinnedAt: 0,
      defaultGroupId: defGroup.id,
      groups: [defGroup],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    state.characters.push(found);
  }
  return found;
}

export function updateCharacterNote(state, characterId, noteText) {
  const character = (state.characters || []).find(c => c.id === characterId);
  if (!character) return null;
  character.note = String(noteText || '').trim();
  character.updatedAt = Date.now();
  return character.note;
}

export function toggleCharacterPin(state, characterId) {
  const character = (state.characters || []).find(c => c.id === characterId);
  if (!character) return null;
  character.pinned = !Boolean(character.pinned);
  character.pinnedAt = character.pinned ? Date.now() : 0;
  character.updatedAt = Date.now();
  return character.pinned;
}

export function deleteCharacter(state, characterId) {
  const idx = (state.characters || []).findIndex(c => c.id === characterId);
  if (idx === -1) return null;
  const [removedChar] = state.characters.splice(idx, 1);

  const prevArchCount = (state.archives || []).length;
  state.archives = (state.archives || []).filter(a => a.characterId !== characterId);
  const removedArchivesCount = prevArchCount - state.archives.length;

  state.regexGroups = (state.regexGroups || []).filter(
    g => !(g.bindType === 'character' && g.characterId === characterId)
  );
  state.regexRules = (state.regexRules || []).filter(
    r => !(r.bindType === 'character' && r.characterId === characterId)
  );

  return {
    character: removedChar,
    removedArchivesCount,
  };
}

export function ensureCharacterGroup(character, groupName) {
  if (!character) return null;
  const clean = String(groupName || '').trim();
  if (!clean || clean === DEFAULT_GROUP_NAME) {
    return character.defaultGroupId;
  }
  const key = normKey(clean);
  let found = (character.groups || []).find(g => normKey(g.name) === key);
  if (!found) {
    found = {
      id: genId('grp'),
      name: clean,
      isDefault: false,
      order: (character.groups || []).length,
    };
    character.groups.push(found);
    character.updatedAt = Date.now();
  }
  return found.id;
}

export function createCharacterGroup(character, groupName) {
  const clean = String(groupName || '').trim();
  if (!character || !clean || clean === DEFAULT_GROUP_NAME) return null;
  const key = normKey(clean);
  const dup = character.groups.find(g => normKey(g.name) === key);
  if (dup) return dup;
  const group = {
    id: genId('grp'),
    name: clean,
    isDefault: false,
    order: character.groups.length,
  };
  character.groups.push(group);
  character.updatedAt = Date.now();
  return group;
}

export function renameCharacterGroup(character, groupId, newName) {
  const clean = String(newName || '').trim();
  if (!character || !clean) return false;
  const group = character.groups.find(g => g.id === groupId);
  if (!group || group.isDefault) return false;
  group.name = clean;
  character.updatedAt = Date.now();
  return true;
}

export function deleteCharacterGroup(state, characterId, groupId) {
  const character = state.characters.find(c => c.id === characterId);
  if (!character) return false;
  const group = character.groups.find(g => g.id === groupId);
  if (!group || group.isDefault) return false;

  // Move all archives inside deleted group back to default group so nothing is lost
  for (const arch of state.archives) {
    if (arch.characterId === characterId && arch.groupId === groupId) {
      arch.groupId = character.defaultGroupId;
      arch.updatedAt = Date.now();
    }
  }

  character.groups = character.groups
    .filter(g => g.id !== groupId)
    .map((g, idx) => ({ ...g, order: idx }));
  character.updatedAt = Date.now();
  return true;
}

export function moveArchive(state, archiveId, targetCharacterId, targetGroupId) {
  const archive = state.archives.find(a => a.id === archiveId);
  const targetChar = state.characters.find(c => c.id === targetCharacterId);
  if (!archive || !targetChar) return false;

  const validGroup = targetChar.groups.some(g => g.id === targetGroupId)
    ? targetGroupId
    : targetChar.defaultGroupId;

  archive.characterId = targetChar.id;
  archive.groupId = validGroup;
  archive.updatedAt = Date.now();
  return true;
}

/* -------------------- Regex Scope & Group Helpers -------------------- */

function regexSignature(rule) {
  return `${rule.characterId || ''}||${rule.findRegex || ''}||${rule.replaceString || ''}||${rule.scope || 'all'}`;
}

export function getUngroupedRegexScopeKey(bindType, characterId) {
  return bindType === 'character' ? `char_${characterId || 'none'}` : 'global';
}

export function isUngroupedRegexEnabled(state, bindType = 'global', characterId = null) {
  const map = state?.settings?.ungroupedRegexEnabled;
  if (!map || typeof map !== 'object') return true;
  const key = getUngroupedRegexScopeKey(bindType, characterId);
  return map[key] !== false;
}

export function toggleUngroupedRegexEnabled(state, bindType = 'global', characterId = null) {
  if (!state?.settings) return true;
  if (!state.settings.ungroupedRegexEnabled || typeof state.settings.ungroupedRegexEnabled !== 'object') {
    state.settings.ungroupedRegexEnabled = {};
  }
  const key = getUngroupedRegexScopeKey(bindType, characterId);
  const next = state.settings.ungroupedRegexEnabled[key] === false;
  state.settings.ungroupedRegexEnabled[key] = next;
  return next;
}

export function toggleRegexGroupEnabled(state, groupId) {
  const g = (state?.regexGroups || []).find(x => x.id === groupId);
  if (!g) return null;
  g.enabled = !(g.enabled !== false);
  return g.enabled;
}

export function isRuleGroupEnabled(state, rule) {
  if (!rule) return false;
  if (rule.groupId) {
    const g = (state?.regexGroups || []).find(x => x.id === rule.groupId);
    if (g) return g.enabled !== false;
  }
  return isUngroupedRegexEnabled(state, rule.bindType, rule.characterId);
}

export function mergeCharacterRegexRules(state, characterId, incomingRules = [], options = {}) {
  if (!characterId || !Array.isArray(incomingRules) || incomingRules.length === 0) {
    return 0;
  }
  const defaultGroupName = typeof options.defaultGroupName === 'string' ? options.defaultGroupName.trim() : '';
  const activePresetName = typeof options.activePresetName === 'string' ? options.activePresetName.trim() : '';

  const normalized = normalizeImportedRegexRules(incomingRules, {
    bindType: 'character',
    characterId,
    groupId: null,
    source: 'imported',
  });

  const existingBySig = new Map();
  for (const existing of state.regexRules) {
    if (existing.bindType === 'character' && existing.characterId === characterId) {
      existingBySig.set(regexSignature(existing), existing);
    }
  }

  let added = 0;
  for (const rule of normalized) {
    const isPreset = rule.importOrigin === 'preset';
    const targetGroupName = isPreset
      ? (rule.groupName || rule.presetName || activePresetName || '预设正则')
      : (rule.groupName || defaultGroupName || '');

    let resolvedGroupId = rule.groupId || null;
    if (targetGroupName) {
      const grp = createRegexGroup(state, {
        name: targetGroupName,
        bindType: 'character',
        characterId,
      });
      if (grp) resolvedGroupId = grp.id;
    }

    delete rule.groupName;
    delete rule.presetName;
    delete rule.importOrigin;

    rule.bindType = 'character';
    rule.characterId = characterId;
    rule.groupId = resolvedGroupId;
    rule.source = 'imported';

    const sig = regexSignature(rule);
    if (existingBySig.has(sig)) {
      const prev = existingBySig.get(sig);
      if (prev) {
        // If previously ungrouped and now carries a group, assign it cleanly
        if (!prev.groupId && resolvedGroupId) {
          prev.groupId = resolvedGroupId;
        }
        // Backfill SillyTavern promptOnly / markdownOnly / placement flags onto previously stored rules
        prev.promptOnly = Boolean(rule.promptOnly);
        prev.markdownOnly = Boolean(rule.markdownOnly);
        if (Array.isArray(rule.placement) && rule.placement.length > 0) {
          prev.placement = [...rule.placement];
        }
        if (prev.promptOnly === true && prev.markdownOnly !== true) {
          prev.enabled = false;
        }
      }
      continue;
    }

    rule.order = state.regexRules.length;
    state.regexRules.push(rule);
    existingBySig.set(sig, rule);
    added++;
  }
  return added;
}

export function isDefaultPlaceholderGroupName(name) {
  const clean = String(name || '').trim();
  if (!clean) return true;
  const lower = clean.toLowerCase();
  return (
    lower === '默认' ||
    lower === '默认分组' ||
    lower === 'default' ||
    lower === '未分组' ||
    lower === 'ungrouped'
  );
}

export function mergeGlobalRegexRules(state, incomingRules = []) {
  if (!Array.isArray(incomingRules) || incomingRules.length === 0) {
    return 0;
  }
  const normalized = normalizeImportedRegexRules(incomingRules, {
    bindType: 'global',
    characterId: null,
    groupId: null,
    source: 'imported',
  });

  let added = 0;
  for (const rule of normalized) {
    const rawTarget = String(rule.importGroup || rule.groupName || '').trim();
    const targetGroupName = !isDefaultPlaceholderGroupName(rawTarget)
      ? rawTarget
      : (rule.sourceType === 'preset'
          ? (rule.presetName ? `预设 · ${rule.presetName}` : '预设附加')
          : '');
    let resolvedGroupId = rule.groupId || null;
    let resolvedGroupName = '';
    if (targetGroupName) {
      const grp = createRegexGroup(state, {
        name: targetGroupName,
        bindType: 'global',
        characterId: null,
      });
      if (grp) {
        resolvedGroupId = grp.id;
        resolvedGroupName = grp.name;
      }
    }

    const keepPresetName = rule.sourceType === 'preset' ? String(rule.presetName || '').trim() : '';
    delete rule.groupName;
    delete rule.importGroup;
    delete rule.importOrigin;

    rule.bindType = 'global';
    rule.characterId = null;
    rule.groupId = resolvedGroupId;
    rule.group = resolvedGroupName;
    if (resolvedGroupName && !rule.originGroup) rule.originGroup = resolvedGroupName;
    rule.groupLockedByUser = Boolean(rule.groupLockedByUser && resolvedGroupName && !isDefaultPlaceholderGroupName(resolvedGroupName));
    if (keepPresetName) rule.presetName = keepPresetName;
    else delete rule.presetName;
    rule.source = 'imported';
    rule.order = state.regexRules.length;
    state.regexRules.push(rule);
    added++;
  }
  return added;
}

export function getRegexRuleFingerprint(rule) {
  if (!rule || typeof rule !== 'object') return '';
  const id = typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim() : '';
  if (id) return id;
  const name = String(rule.name || rule.scriptName || rule.script_name || '').trim();
  const find = String(rule.findRegex || rule.find_regex || '').trim();
  if (!name && !find) return '';
  return `${name}::${find}`;
}

function getRegexNameFindFingerprint(rule) {
  const name = String(rule?.name || rule?.scriptName || rule?.script_name || '').trim();
  const find = String(rule?.findRegex || rule?.find_regex || '').trim();
  if (!name && !find) return '';
  return `${name}::${find}`;
}

function ensureRegexGroupLocationsMap(state) {
  if (!state || typeof state !== 'object') return {};
  if (!state.regex_group_locations || typeof state.regex_group_locations !== 'object' || Array.isArray(state.regex_group_locations)) {
    state.regex_group_locations = {};
  }
  return state.regex_group_locations;
}

export function lookupRememberedRegexGroup(state, rule) {
  const map = state?.regex_group_locations;
  if (!map || typeof map !== 'object' || !rule) return '';
  const id = typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim() : '';
  if (id && typeof map[id] === 'string' && !isDefaultPlaceholderGroupName(map[id])) {
    return map[id].trim();
  }
  const nf = getRegexNameFindFingerprint(rule);
  if (nf && typeof map[nf] === 'string' && !isDefaultPlaceholderGroupName(map[nf])) {
    return map[nf].trim();
  }
  return '';
}

export function recordRegexGroupLocation(state, rule, groupName) {
  if (!state || !rule) return '';
  const map = ensureRegexGroupLocationsMap(state);
  const cleanGroup = String(groupName || '').trim();
  const id = typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim() : '';
  const nf = getRegexNameFindFingerprint(rule);
  if (cleanGroup && !isDefaultPlaceholderGroupName(cleanGroup)) {
    if (id) map[id] = cleanGroup;
    if (nf) map[nf] = cleanGroup;
    return cleanGroup;
  }
  if (id) delete map[id];
  if (nf) delete map[nf];
  return '';
}

/**
 * Deduplicate and merge active `global_regexes` carried by imported/pushed `.stbox.json`
 * into the App's Global Regex store (`bindType: 'global'`).
 * - Strictly skips `promptOnly === true && markdownOnly !== true` (and explicitly disabled rules).
 * - Deduplication key priority: 1) `id`  2) `scriptName + findRegex`.
 * - Preserves `sourceType` ('global'|'preset'), `presetName`, `originGroup`, `group`, and `groupLockedByUser`.
 * - Only rules explicitly moved by the user in the App (`groupLockedByUser === true` with a non-default group)
 *   are pinned to their user-chosen group; unpinned/default rules automatically update to the newly detected group.
 */
export function syncActiveGlobalRegexRules(state, incomingRules = []) {
  if (!state || !Array.isArray(incomingRules) || incomingRules.length === 0) {
    return { synced: 0, added: 0, updated: 0, groupUpdated: 0 };
  }
  if (!Array.isArray(state.regexRules)) {
    state.regexRules = [];
  }
  ensureRegexGroupLocationsMap(state);

  const normalized = normalizeImportedRegexRules(incomingRules, {
    bindType: 'global',
    characterId: null,
    groupId: null,
    source: 'imported',
  });

  const nameFindKey = (name, findRegex) => `${normKey(name)}||${String(findRegex || '')}`;
  const byId = new Map();
  const byNameFind = new Map();
  for (const existing of state.regexRules) {
    if (!existing || existing.bindType === 'character') continue;
    if (existing.id) byId.set(String(existing.id), existing);
    byNameFind.set(nameFindKey(existing.name, existing.findRegex), existing);
  }

  const resolveIncomingGroupName = (rule, sourceType, presetName) => {
    const candidates = [rule.importGroup, rule.groupName];
    for (const c of candidates) {
      const clean = String(c || '').trim();
      if (clean && !isDefaultPlaceholderGroupName(clean)) {
        return clean;
      }
    }
    if (sourceType === 'preset') {
      return presetName ? `预设 · ${presetName}` : '预设附加';
    }
    return '全局正则';
  };

  let added = 0;
  let updated = 0;
  let groupUpdated = 0;

  for (let i = 0; i < normalized.length; i++) {
    const rule = normalized[i];
    if (!rule || !rule.findRegex) continue;
    if (isPromptOnlyRule(rule)) continue;
    if (!rule.enabled) continue;

    const sourceType = rule.sourceType === 'preset' ? 'preset' : 'global';
    const presetName = sourceType === 'preset' ? String(rule.presetName || '').trim() : '';
    const incomingGroupName = resolveIncomingGroupName(rule, sourceType, presetName);
    const rememberedGroupName = lookupRememberedRegexGroup(state, rule);

    delete rule.groupName;
    delete rule.importGroup;
    delete rule.importOrigin;

    const idKey = rule.id ? String(rule.id) : '';
    const nfKey = nameFindKey(rule.name, rule.findRegex);
    const existing = (idKey && byId.get(idKey)) || byNameFind.get(nfKey) || null;

    if (existing) {
      existing.name = rule.name;
      existing.findRegex = rule.findRegex;
      existing.replaceString = rule.replaceString;
      existing.trimStrings = Array.isArray(rule.trimStrings) ? [...rule.trimStrings] : [];
      existing.scope = rule.scope;
      existing.placement = Array.isArray(rule.placement) && rule.placement.length > 0 ? [...rule.placement] : [2];
      existing.promptOnly = Boolean(rule.promptOnly);
      existing.markdownOnly = Boolean(rule.markdownOnly);
      existing.substituteRegex = rule.substituteRegex ?? 0;
      existing.minDepth = rule.minDepth ?? null;
      existing.maxDepth = rule.maxDepth ?? null;
      existing.sourceType = sourceType;
      if (presetName) existing.presetName = presetName;
      else if (sourceType === 'global') delete existing.presetName;

      const currentGrpObj = existing.groupId
        ? (state.regexGroups || []).find(g => g.id === existing.groupId)
        : null;
      const currentGroupName = currentGrpObj ? currentGrpObj.name : String(existing.group || '').trim();
      const isUserLocked = existing.groupLockedByUser === true && !isDefaultPlaceholderGroupName(currentGroupName);

      if (isUserLocked) {
        // Strictly preserve user's manually chosen group; ensure group exists in state.regexGroups
        if (!currentGrpObj && currentGroupName) {
          const restoredGrp = createRegexGroup(state, {
            name: currentGroupName,
            bindType: 'global',
            characterId: null,
          });
          if (restoredGrp) {
            existing.groupId = restoredGrp.id;
            existing.group = restoredGrp.name;
          }
        } else if (currentGrpObj) {
          existing.group = currentGrpObj.name;
        }
        if (!existing.originGroup || isDefaultPlaceholderGroupName(existing.originGroup)) {
          existing.originGroup = incomingGroupName;
        }
      } else {
        // Historical default/ungrouped or unpinned rule: auto-update to newly detected valid group
        const prevGroupId = existing.groupId || null;
        const prevGroupName = currentGroupName;
        const targetGrp = createRegexGroup(state, {
          name: incomingGroupName,
          bindType: 'global',
          characterId: null,
        });
        if (targetGrp) {
          existing.groupId = targetGrp.id;
          existing.group = targetGrp.name;
          existing.originGroup = targetGrp.name;
          existing.groupLockedByUser = false;
          // Prune any stale non-user-locked entry in regex_group_locations
          recordRegexGroupLocation(state, existing, '');
          if (prevGroupId !== targetGrp.id || normKey(prevGroupName) !== normKey(targetGrp.name)) {
            groupUpdated++;
          }
        }
      }

      if (existing.id) byId.set(String(existing.id), existing);
      byNameFind.set(nameFindKey(existing.name, existing.findRegex), existing);
      updated++;
      continue;
    }

    const useRemembered = Boolean(rememberedGroupName && !isDefaultPlaceholderGroupName(rememberedGroupName));
    const targetGroupName = useRemembered ? rememberedGroupName : incomingGroupName;
    let resolvedGroupId = rule.groupId || null;
    let resolvedGroupName = '';
    if (targetGroupName) {
      const grp = createRegexGroup(state, {
        name: targetGroupName,
        bindType: 'global',
        characterId: null,
      });
      if (grp) {
        resolvedGroupId = grp.id;
        resolvedGroupName = grp.name;
      }
    }

    rule.bindType = 'global';
    rule.characterId = null;
    rule.groupId = resolvedGroupId;
    rule.group = resolvedGroupName;
    rule.originGroup = incomingGroupName;
    rule.groupLockedByUser = useRemembered;
    rule.sourceType = sourceType;
    if (presetName) rule.presetName = presetName;
    else delete rule.presetName;
    rule.enabled = true;
    rule.mode = rule.mode === 'direct' ? 'direct' : 'surface';
    rule.source = 'imported';
    rule.order = state.regexRules.length;
    state.regexRules.push(rule);
    // Do NOT write to regex_group_locations on auto-import; only user manual moves lock & record locations.
    if (idKey) byId.set(idKey, rule);
    byNameFind.set(nfKey, rule);
    added++;
  }

  return { synced: added + updated, added, updated, groupUpdated };
}

export function createRegexGroup(state, { name, bindType = 'global', characterId = null, enabled = true }) {
  const clean = String(name || '').trim();
  if (!clean) return null;
  const scopedType = bindType === 'character' ? 'character' : 'global';
  const charId = scopedType === 'character' ? (characterId || null) : null;

  const dup = state.regexGroups.find(
    g => g.bindType === scopedType && g.characterId === charId && normKey(g.name) === normKey(clean)
  );
  if (dup) return dup;

  const group = {
    id: genId('rgrp'),
    name: clean,
    bindType: scopedType,
    characterId: charId,
    enabled: enabled !== false,
    order: state.regexGroups.length,
  };
  state.regexGroups.push(group);
  return group;
}

export function renameRegexGroup(state, groupId, newName) {
  const clean = String(newName || '').trim();
  if (!clean) return false;
  const g = state.regexGroups.find(x => x.id === groupId);
  if (!g) return false;
  g.name = clean;
  for (const r of state.regexRules || []) {
    if (r.groupId === groupId) {
      r.group = clean;
      if (r.bindType !== 'character' && r.groupLockedByUser === true) {
        recordRegexGroupLocation(state, r, clean);
      }
    }
  }
  return true;
}

export function deleteRegexGroup(state, groupId) {
  const exists = state.regexGroups.some(g => g.id === groupId);
  if (!exists) return false;
  // Move rules inside deleted group back to "未分组" (null) and unlock so future syncs can reassign cleanly
  for (const r of state.regexRules) {
    if (r.groupId === groupId) {
      r.groupId = null;
      r.group = '';
      r.groupLockedByUser = false;
      if (r.bindType !== 'character') {
        recordRegexGroupLocation(state, r, '');
      }
    }
  }
  state.regexGroups = state.regexGroups.filter(g => g.id !== groupId);
  return true;
}

/* -------------------- Schema v1 -> v2 Lossless Migration -------------------- */

function normalizeRegexRuleItem(rule, idx, validCharIds, validGroupIds) {
  if (!rule || typeof rule !== 'object' || !rule.findRegex) return null;
  const isChar = rule.bindType === 'character' && rule.characterId && validCharIds.has(rule.characterId);
  const bindType = isChar ? 'character' : 'global';
  const characterId = isChar ? rule.characterId : null;
  const groupId = rule.groupId && validGroupIds.has(rule.groupId) ? rule.groupId : null;

  const promptOnly = Boolean(rule.promptOnly ?? rule.prompt_only);
  const markdownOnly = Boolean(rule.markdownOnly ?? rule.markdown_only);
  const rawPlacement = Array.isArray(rule.placement)
    ? rule.placement.map(Number).filter(Number.isFinite)
    : null;
  let scope = rule.scope === 'ai' || rule.scope === 'user' || rule.scope === 'all' ? rule.scope : null;
  if (!scope && rawPlacement && rawPlacement.length > 0) {
    const hasUser = rawPlacement.includes(1);
    const hasAi = rawPlacement.includes(2);
    if (hasAi && !hasUser) scope = 'ai';
    else if (hasUser && !hasAi) scope = 'user';
    else scope = 'all';
  }
  scope = scope || 'all';
  const placement = rawPlacement && rawPlacement.length > 0
    ? rawPlacement
    : (scope === 'user' ? [1] : scope === 'ai' ? [2] : [1, 2]);
  const isPromptOnlyOnly = promptOnly === true && markdownOnly !== true;

  const rawSourceType = rule.sourceType;
  const sourceType = rawSourceType === 'preset'
    ? 'preset'
    : (rawSourceType === 'local' || bindType === 'character' ? 'local' : 'global');
  const presetName = typeof rule.presetName === 'string' && rule.presetName.trim() ? rule.presetName.trim() : '';
  const originGroup = typeof rule.originGroup === 'string' && rule.originGroup.trim() ? rule.originGroup.trim() : '';
  const group = typeof rule.group === 'string' && rule.group.trim() ? rule.group.trim() : '';

  const normalized = {
    id: rule.id || genId('rx'),
    name: String(rule.name || rule.scriptName || rule.script_name || '未命名正则'),
    findRegex: String(rule.findRegex),
    replaceString: String(rule.replaceString ?? rule.replace_string ?? ''),
    trimStrings: Array.isArray(rule.trimStrings)
      ? rule.trimStrings
      : (Array.isArray(rule.trim_strings) ? rule.trim_strings : []),
    mode: rule.mode === 'direct' ? 'direct' : 'surface',
    scope,
    placement,
    promptOnly,
    markdownOnly,
    substituteRegex: rule.substituteRegex ?? rule.substitute_regex ?? 0,
    minDepth: rule.minDepth ?? rule.min_depth ?? null,
    maxDepth: rule.maxDepth ?? rule.max_depth ?? null,
    enabled: isPromptOnlyOnly
      ? false
      : (rule.enabled !== undefined ? Boolean(rule.enabled) : !Boolean(rule.disabled)),
    bindType,
    characterId,
    groupId,
    sourceType,
    groupLockedByUser: Boolean(rule.groupLockedByUser),
    source: rule.source === 'imported' ? 'imported' : 'manual',
    order: typeof rule.order === 'number' ? rule.order : idx,
  };
  if (presetName) normalized.presetName = presetName;
  if (originGroup) normalized.originGroup = originGroup;
  if (group) normalized.group = group;
  return normalized;
}

export function migrateV1ToV2(raw) {
  const settings = { ...createBaseSettings(), ...(raw?.settings || {}) };
  const cssThemes = Array.isArray(raw?.cssThemes) && raw.cssThemes.length > 0
    ? raw.cssThemes
    : structuredClone(DEFAULT_CSS_THEMES);

  const v2 = {
    type: 'st_vault_full_backup',
    version: 2,
    settings,
    characters: [],
    archives: [],
    regexGroups: [],
    regexRules: [],
    cssThemes,
  };

  // 1. Migrate legacy global regex rules into bindType: 'global', groupId: null
  const rawGlobalRules = Array.isArray(raw?.regexRules) ? raw.regexRules : structuredClone(DEFAULT_REGEX_RULES);
  rawGlobalRules.forEach((r, idx) => {
    if (!r || !r.findRegex) return;
    const promptOnly = Boolean(r.promptOnly ?? r.prompt_only);
    const markdownOnly = Boolean(r.markdownOnly ?? r.markdown_only);
    const rawPlacement = Array.isArray(r.placement)
      ? r.placement.map(Number).filter(Number.isFinite)
      : null;
    const scope = r.scope === 'ai' || r.scope === 'user' ? r.scope : 'all';
    const placement = rawPlacement && rawPlacement.length > 0
      ? rawPlacement
      : (scope === 'user' ? [1] : scope === 'ai' ? [2] : [1, 2]);
    const isPromptOnlyOnly = promptOnly === true && markdownOnly !== true;

    v2.regexRules.push({
      id: r.id || genId('rx'),
      name: String(r.name || r.scriptName || '未命名正则'),
      findRegex: String(r.findRegex),
      replaceString: String(r.replaceString ?? ''),
      trimStrings: Array.isArray(r.trimStrings) ? r.trimStrings : [],
      mode: r.mode === 'direct' ? 'direct' : 'surface',
      scope,
      placement,
      promptOnly,
      markdownOnly,
      enabled: isPromptOnlyOnly
        ? false
        : (r.enabled !== undefined ? Boolean(r.enabled) : !Boolean(r.disabled)),
      bindType: 'global',
      characterId: null,
      groupId: null,
      source: r.source === 'imported' ? 'imported' : 'manual',
      order: idx,
    });
  });

  // 2. Migrate legacy archives into Character -> Default Group -> Archive
  const rawArchives = Array.isArray(raw?.archives) ? raw.archives : [];
  for (const arch of rawArchives) {
    if (!arch || typeof arch !== 'object') continue;
    const charName = String(arch.charName || '未命名角色').trim() || '未命名角色';
    const charObj = ensureCharacter(v2, charName, arch.charAvatar || '');

    // Lift legacy archive.snapshotRegex into first-class character-scoped regex rules
    if (Array.isArray(arch.snapshotRegex) && arch.snapshotRegex.length > 0) {
      mergeCharacterRegexRules(v2, charObj.id, arch.snapshotRegex);
    }

    const migratedArch = {
      id: arch.id || genId('arch'),
      characterId: charObj.id,
      groupId: charObj.defaultGroupId,
      title: arch.title || `${charName} · 聊天归档`,
      charName,
      userName: arch.userName || settings.fallbackUserName || 'User',
      cssThemeId: arch.cssThemeId || '',
      customCss: arch.customCss || '',
      createdAt: arch.createdAt || Date.now(),
      updatedAt: arch.updatedAt || Date.now(),
      messages: Array.isArray(arch.messages) ? arch.messages : [],
    };
    const migratedChatVars = cloneVariablesObject(arch.chat_variables);
    if (migratedChatVars) {
      migratedArch.chat_variables = migratedChatVars;
    }
    v2.archives.push(migratedArch);
  }

  return v2;
}

export function normalizeVaultState(raw) {
  if (!raw || typeof raw !== 'object') {
    return createInitialState();
  }

  // Trigger lossless migration if v1 state or missing characters array
  if (!raw.version || raw.version < 2 || !Array.isArray(raw.characters)) {
    return migrateV1ToV2(raw);
  }

  const settings = { ...createBaseSettings(), ...(raw.settings || {}) };
  settings.frontendCardRenderEnabled = settings.frontendCardRenderEnabled !== false;
  settings.cotFoldEnabled = settings.cotFoldEnabled !== false;
  settings.cotRules = normalizeCotRules(raw.settings?.cotRules);
  settings.localReceiverAutoStartV2 = settings.localReceiverAutoStartV2 !== false;
  settings.readerStyle = { ...DEFAULT_READER_STYLE, ...(settings.readerStyle || {}) };
  settings.appearancePresets = Array.isArray(settings.appearancePresets)
    ? settings.appearancePresets.map(normalizeAppearancePreset).filter(Boolean)
    : [];
  const validPresetIds = new Set(settings.appearancePresets.map(p => p.id));
  settings.activeAppearancePresetId = validPresetIds.has(settings.activeAppearancePresetId) ? settings.activeAppearancePresetId : '';
  settings.defaultLightPresetId = validPresetIds.has(settings.defaultLightPresetId) ? settings.defaultLightPresetId : '';
  settings.defaultDarkPresetId = validPresetIds.has(settings.defaultDarkPresetId) ? settings.defaultDarkPresetId : '';
  settings.ungroupedRegexEnabled = (settings.ungroupedRegexEnabled && typeof settings.ungroupedRegexEnabled === 'object')
    ? { ...settings.ungroupedRegexEnabled }
    : {};
  const readerBgImage = typeof raw.readerBgImage === 'string' ? raw.readerBgImage : '';
  if (readerBgImage) {
    settings.readerStyle.hasBgImage = true;
  }

  const cssThemes = Array.isArray(raw.cssThemes) && raw.cssThemes.length > 0
    ? raw.cssThemes
    : structuredClone(DEFAULT_CSS_THEMES);

  const characters = raw.characters
    .filter(c => c && typeof c === 'object')
    .map(normalizeCharacter);

  const rawLocations = (raw.regex_group_locations && typeof raw.regex_group_locations === 'object' && !Array.isArray(raw.regex_group_locations))
    ? raw.regex_group_locations
    : {};
  const regex_group_locations = {};
  for (const [k, v] of Object.entries(rawLocations)) {
    if (typeof k === 'string' && k.trim() && typeof v === 'string' && !isDefaultPlaceholderGroupName(v)) {
      regex_group_locations[k.trim()] = v.trim();
    }
  }

  const state = {
    type: 'st_vault_full_backup',
    version: 2,
    settings,
    readerBgImage,
    characters,
    archives: [],
    regexGroups: [],
    regexRules: [],
    regex_group_locations,
    cssThemes,
  };

  const charMap = new Map(state.characters.map(c => [c.id, c]));

  // Normalize archives and guarantee every archive belongs to a valid Character & Group
  const rawArchives = Array.isArray(raw.archives) ? raw.archives : [];
  for (const arch of rawArchives) {
    if (!arch || typeof arch !== 'object') continue;
    let charObj = arch.characterId ? charMap.get(arch.characterId) : null;
    if (!charObj) {
      charObj = ensureCharacter(state, arch.charName || '未命名角色', arch.charAvatar || '');
      charMap.set(charObj.id, charObj);
    }
    const validGroupId = charObj.groups.some(g => g.id === arch.groupId)
      ? arch.groupId
      : charObj.defaultGroupId;

    const normalizedArch = {
      id: arch.id || genId('arch'),
      characterId: charObj.id,
      groupId: validGroupId,
      title: arch.title || `${charObj.name} · 聊天归档`,
      charName: arch.charName || charObj.name,
      userName: arch.userName || settings.fallbackUserName || 'User',
      cssThemeId: arch.cssThemeId || '',
      customCss: arch.customCss || '',
      createdAt: arch.createdAt || Date.now(),
      updatedAt: arch.updatedAt || Date.now(),
      messages: Array.isArray(arch.messages) ? arch.messages : [],
    };
    const chatVars = cloneVariablesObject(arch.chat_variables);
    if (chatVars) {
      normalizedArch.chat_variables = chatVars;
    }
    state.archives.push(normalizedArch);
  }

  const validCharIds = new Set(state.characters.map(c => c.id));

  // Normalize regexGroups
  const rawRegexGroups = Array.isArray(raw.regexGroups) ? raw.regexGroups : [];
  rawRegexGroups.forEach((g, idx) => {
    if (!g || typeof g !== 'object' || !g.name) return;
    const isChar = g.bindType === 'character' && g.characterId && validCharIds.has(g.characterId);
    state.regexGroups.push({
      id: g.id || genId('rgrp'),
      name: String(g.name).trim(),
      bindType: isChar ? 'character' : 'global',
      characterId: isChar ? g.characterId : null,
      enabled: g.enabled !== false,
      order: typeof g.order === 'number' ? g.order : idx,
    });
  });

  const validGroupIds = new Set(state.regexGroups.map(g => g.id));

  // Normalize regexRules
  const rawRules = Array.isArray(raw.regexRules) ? raw.regexRules : [];
  rawRules.forEach((r, idx) => {
    const norm = normalizeRegexRuleItem(r, idx, validCharIds, validGroupIds);
    if (norm) state.regexRules.push(norm);
  });

  // Also lift any stray legacy snapshotRegex if present on a v2 archive
  for (let i = 0; i < rawArchives.length; i++) {
    const rawArch = rawArchives[i];
    if (rawArch && Array.isArray(rawArch.snapshotRegex) && rawArch.snapshotRegex.length > 0) {
      const targetArch = state.archives.find(a => a.id === rawArch.id);
      if (targetArch) {
        mergeCharacterRegexRules(state, targetArch.characterId, rawArch.snapshotRegex);
      }
    }
  }

  return state;
}

/* -------------------- IndexedDB & Native Bridge Persistence -------------------- */

function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function loadReaderBgImage(fallbackFromState = '') {
  try {
    const db = await openIdb();
    const saved = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(READER_BG_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (typeof saved === 'string' && saved.startsWith('data:image/')) {
      return saved;
    }
  } catch (e) {
    console.warn('[ST Vault] IndexedDB loadReaderBgImage fallback:', e);
  }
  if (typeof fallbackFromState === 'string' && fallbackFromState.startsWith('data:image/')) {
    return fallbackFromState;
  }
  return '';
}

export async function saveReaderBgImage(state, dataUrl) {
  const clean = typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : '';
  if (state) {
    state.readerBgImage = clean;
    if (state.settings?.readerStyle) {
      state.settings.readerStyle.hasBgImage = Boolean(clean);
    }
  }
  try {
    const db = await openIdb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      if (clean) {
        tx.objectStore(STORE_NAME).put(clean, READER_BG_KEY);
      } else {
        tx.objectStore(STORE_NAME).delete(READER_BG_KEY);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('[ST Vault] IndexedDB saveReaderBgImage error:', e);
  }
}

export async function listBgImageAssets() {
  try {
    const db = await openIdb();
    const list = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(BG_IMAGES_META_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (Array.isArray(list)) {
      return list.filter(item => item && typeof item.id === 'string');
    }
  } catch (e) {
    console.warn('[ST Vault] IndexedDB listBgImageAssets error:', e);
  }
  return [];
}

export async function saveBgImageAsset(dataUrl, existingId = '') {
  const clean = typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : '';
  if (!clean) return '';
  const id = existingId && typeof existingId === 'string' ? existingId : genId('bg');
  const meta = { id, size: clean.length, createdAt: Date.now() };
  try {
    const db = await openIdb();
    const currentList = await listBgImageAssets();
    const nextList = [...currentList.filter(x => x.id !== id), meta];
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(clean, BG_IMAGE_DATA_PREFIX + id);
      store.put(nextList, BG_IMAGES_META_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return id;
  } catch (e) {
    console.warn('[ST Vault] IndexedDB saveBgImageAsset error:', e);
    return '';
  }
}

export async function loadBgImageAsset(id) {
  if (!id || typeof id !== 'string') return '';
  try {
    const db = await openIdb();
    const saved = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(BG_IMAGE_DATA_PREFIX + id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (typeof saved === 'string' && saved.startsWith('data:image/')) {
      return saved;
    }
    if (id === 'bg_legacy') {
      return await loadReaderBgImage('');
    }
  } catch (e) {
    console.warn('[ST Vault] IndexedDB loadBgImageAsset error:', e);
  }
  return '';
}

export async function deleteBgImageAsset(id) {
  if (!id || typeof id !== 'string') return [];
  try {
    const db = await openIdb();
    const currentList = await listBgImageAssets();
    const nextList = currentList.filter(item => item.id !== id);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(BG_IMAGE_DATA_PREFIX + id);
      store.put(nextList, BG_IMAGES_META_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return nextList;
  } catch (e) {
    console.warn('[ST Vault] IndexedDB deleteBgImageAsset error:', e);
    return [];
  }
}

export async function listCustomFonts() {
  try {
    const db = await openIdb();
    const list = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(CUSTOM_FONTS_META_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (Array.isArray(list)) {
      return list.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string');
    }
  } catch (e) {
    console.warn('[ST Vault] IndexedDB listCustomFonts error:', e);
  }
  return [];
}

export async function saveCustomFont({ name, format = '', mime = '', buffer }) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) {
    throw new Error('字体文件内容为空或无效');
  }
  const cleanName = String(name || '自定义字体').trim().slice(0, 64) || '自定义字体';
  const id = genId('font');
  const meta = {
    id,
    name: cleanName,
    format: String(format || '').toLowerCase(),
    mime: String(mime || 'font/ttf'),
    size: buffer.byteLength,
    createdAt: Date.now(),
  };

  const db = await openIdb();
  const currentList = await listCustomFonts();
  const nextList = [...currentList, meta];

  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(buffer, CUSTOM_FONT_DATA_PREFIX + id);
    store.put(nextList, CUSTOM_FONTS_META_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('保存字体到 IndexedDB 失败'));
  });
  return meta;
}

export async function loadCustomFontBuffer(id) {
  if (!id) return null;
  try {
    const db = await openIdb();
    const data = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(CUSTOM_FONT_DATA_PREFIX + id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (data instanceof ArrayBuffer) return data;
    if (data instanceof Blob) return await data.arrayBuffer();
  } catch (e) {
    console.warn('[ST Vault] IndexedDB loadCustomFontBuffer error:', e);
  }
  return null;
}

export async function deleteCustomFont(id) {
  if (!id) return [];
  const db = await openIdb();
  const currentList = await listCustomFonts();
  const nextList = currentList.filter(item => item.id !== id);
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.delete(CUSTOM_FONT_DATA_PREFIX + id);
    store.put(nextList, CUSTOM_FONTS_META_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('删除字体失败'));
  });
  return nextList;
}

export async function loadVaultState() {
  // 1. Prefer Android Native File Storage when running inside APK
  if (window.AndroidBridge && typeof window.AndroidBridge.loadVaultJson === 'function') {
    try {
      const raw = window.AndroidBridge.loadVaultJson();
      if (raw && raw.trim().startsWith('{')) {
        const parsed = JSON.parse(raw);
        const normalized = normalizeVaultState(parsed);
        const bgImg = await loadReaderBgImage(normalized.readerBgImage);
        normalized.readerBgImage = bgImg;
        normalized.settings.readerStyle.hasBgImage = Boolean(bgImg);
        if (!parsed.version || parsed.version < 2) {
          await saveVaultState(normalized);
        }
        return normalized;
      }
    } catch (e) {
      console.warn('[ST Vault] Native load fallback:', e);
    }
  }

  // 2. Browser IndexedDB
  try {
    const db = await openIdb();
    const saved = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(STATE_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (saved && typeof saved === 'object') {
      const normalized = normalizeVaultState(saved);
      const bgImg = await loadReaderBgImage(normalized.readerBgImage);
      normalized.readerBgImage = bgImg;
      normalized.settings.readerStyle.hasBgImage = Boolean(bgImg);
      if (!saved.version || saved.version < 2) {
        await saveVaultState(normalized);
      }
      return normalized;
    }
  } catch (e) {
    console.warn('[ST Vault] IndexedDB load fallback:', e);
  }

  const initial = createInitialState();
  await saveVaultState(initial);
  return initial;
}

export async function saveVaultState(state) {
  const payload = {
    ...state,
    type: 'st_vault_full_backup',
    version: 2,
    updatedAt: Date.now(),
  };

  if (window.AndroidBridge && typeof window.AndroidBridge.saveVaultJson === 'function') {
    try {
      window.AndroidBridge.saveVaultJson(JSON.stringify(payload));
    } catch (e) {
      console.error('[ST Vault] Native save error:', e);
    }
  }

  try {
    const db = await openIdb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(payload, STATE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('[ST Vault] IndexedDB save error:', e);
  }
}

/* -------------------- File Export & System Share -------------------- */

export async function downloadTextFile(filename, textContent, mimeType = 'application/json;charset=utf-8') {
  if (window.AndroidBridge && typeof window.AndroidBridge.exportTextFile === 'function') {
    const ok = window.AndroidBridge.exportTextFile(filename, textContent);
    if (ok) return true;
  }

  try {
    const resp = await fetch('/api/stash-export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename, content: textContent, mimeType }),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data && data.url) {
        const win = window.open(data.url, '_blank', 'noopener');
        if (!win) {
          const a = document.createElement('a');
          a.href = data.url;
          a.target = '_blank';
          a.rel = 'noopener';
          document.body.appendChild(a);
          a.click();
          setTimeout(() => a.remove(), 400);
        }
        return true;
      }
    }
  } catch (_) {
    // Offline or static file server — fall through to Blob download
  }

  const blob = new Blob([textContent], { type: mimeType });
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
  return true;
}

export async function shareBlobViaSystemSheet(filename, blob, mimeType = 'application/octet-stream') {
  const file = new File([blob], filename, { type: mimeType });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    await navigator.share({
      title: filename,
      files: [file],
    });
    return { shared: true };
  }
  return { shared: false };
}

/* -------------------- Archive Package & File Parsers (v2 + v1 + JSONL + TXT) -------------------- */

function normalizeFloor(msg, index, fallbackChar, fallbackUser) {
  const isUser = Boolean(msg.is_user);
  const speaker = msg.name || (isUser ? fallbackUser : fallbackChar);

  const baseText = typeof msg.mes === 'string' ? msg.mes : (typeof msg.content === 'string' ? msg.content : '');

  const swipes = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? [...msg.swipes] : [baseText];
  const swipeId = typeof msg.swipe_id === 'number' && msg.swipe_id >= 0 && msg.swipe_id < swipes.length
    ? msg.swipe_id
    : 0;

  if (baseText && swipes[swipeId] !== baseText) {
    swipes[swipeId] = baseText;
  }

  const floorObj = {
    id: msg.id || ('m_' + Date.now() + '_' + index + '_' + Math.random().toString(36).slice(2, 6)),
    name: speaker,
    is_user: isUser,
    send_date: msg.send_date || '',
    swipe_id: swipeId,
    swipes,
    mes: swipes[swipeId] ?? baseText,
  };
  if (msg.extra && typeof msg.extra.reasoning === 'string' && msg.extra.reasoning.trim()) {
    floorObj.extra = { reasoning: msg.extra.reasoning };
  }
  if (typeof msg.reasoning === 'string' && msg.reasoning.trim()) {
    floorObj.reasoning = msg.reasoning;
  }
  const swipeInfo = cloneSwipeInfoArray(msg.swipe_info, swipes.length);
  if (swipeInfo) {
    floorObj.swipe_info = swipeInfo;
  }
  const swipeVars = cloneSwipeVariablesArray(
    Array.isArray(msg.swipe_variables) ? msg.swipe_variables : (Array.isArray(msg.variables) ? msg.variables : null),
    swipes.length
  );
  if (swipeVars) {
    floorObj.swipe_variables = swipeVars;
  }
  const msgVars = (swipeVars && cloneVariablesObject(swipeVars[swipeId])) || resolveMessageVariables(msg.variables, swipeId);
  if (msgVars) {
    floorObj.variables = msgVars;
  }
  return floorObj;
}

/**
 * Parse incoming file or HTTP push payload into a normalized import bundle:
 * { archive, targetCharacter: { name, avatar }, targetGroup: string|null, importedCharacterRegex: Array, importedGlobalRegex: Array }
 */
export function parseArchiveFromContent(rawContent, filename = '未命名归档', options = {}) {
  const defaultGroup = options.defaultGroup || options.defaultFolder || null;
  const fallbackUser = options.fallbackUser || 'User';
  const cleanTitle = filename.replace(/\.(stbox\.json|stbox|jsonl|json|txt|md)$/i, '') || '新归档记录';

  const trimmed = (rawContent || '').trim();
  if (!trimmed) {
    throw new Error('文件内容为空');
  }

  // Case 1: Single JSON object (v2 / v1 st_vault_package or single archive)
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj.type === 'st_vault_full_backup' && Array.isArray(obj.archives)) {
        throw new Error('检测到这是【整库全量备份文件】，请使用下方的「导入备份文件」按钮进行还原或合并。');
      }

      const rawMsgs = Array.isArray(obj.messages) ? obj.messages : (Array.isArray(obj.chat) ? obj.chat : null);
      if (rawMsgs) {
        const charName = (
          obj.targetCharacter?.name ||
          obj.charName ||
          obj.character_name ||
          cleanTitle
        ).trim() || '未命名角色';
        const charAvatar = obj.targetCharacter?.avatar || obj.charAvatar || '';
        const userName = obj.userName || obj.user_name || fallbackUser;
        const targetGroup = (
          obj.targetGroup !== undefined ? obj.targetGroup : (obj.groupName || null)
        );

        // v2 prefers `characterRegex`; v1 fallback reads `snapshotRegex`; also support optional `presetRegex`
        const activePresetName = typeof obj.activePresetName === 'string' ? obj.activePresetName.trim() : '';
        const rawCharRegex = Array.isArray(obj.characterRegex)
          ? obj.characterRegex
          : (Array.isArray(obj.snapshotRegex) ? obj.snapshotRegex : []);
        const rawPresetRegex = Array.isArray(obj.presetRegex)
          ? obj.presetRegex.map(r => (r && typeof r === 'object' ? {
              ...r,
              source: 'preset',
              group: r.group || r.groupName || r.presetName || activePresetName || '预设正则',
            } : r))
          : [];
        const rawGlobalRegex = Array.isArray(obj.global_regexes) ? obj.global_regexes : [];

        const archiveObj = {
          id: genId('arch'),
          characterId: '',
          groupId: '',
          title: obj.title || `${charName} · 聊天归档`,
          charName,
          userName,
          cssThemeId: obj.cssThemeId || '',
          customCss: obj.customCss || '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: rawMsgs.map((m, idx) => normalizeFloor(m, idx, charName, userName)),
        };
        const chatVars = cloneVariablesObject(
          obj.chat_variables ?? obj.chatMetadata?.variables ?? obj.chat_metadata?.variables
        );
        if (chatVars) {
          archiveObj.chat_variables = chatVars;
        }

        return {
          targetCharacter: { name: charName, avatar: charAvatar },
          targetGroup: targetGroup && String(targetGroup).trim() ? String(targetGroup).trim() : null,
          activePresetName,
          importedCharacterRegex: [...rawCharRegex, ...rawPresetRegex],
          importedGlobalRegex: rawGlobalRegex,
          archive: archiveObj,
        };
      }
    } catch (err) {
      if (err.message.includes('整库全量备份')) throw err;
      // Fall through to .jsonl parser
    }
  }

  // Case 2: SillyTavern .jsonl (each line is a JSON object)
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length > 0 && lines[0].startsWith('{')) {
    try {
      const parsedLines = lines.map(l => JSON.parse(l));
      let userName = fallbackUser;
      let charName = cleanTitle;
      let startIdx = 0;

      const first = parsedLines[0];
      let jsonlChatVars = null;
      if (first && first.mes === undefined && (first.user_name || first.character_name || first.chat_metadata)) {
        userName = first.user_name || userName;
        charName = first.character_name || charName;
        jsonlChatVars = cloneVariablesObject(first.chat_metadata?.variables ?? first.chat_variables);
        startIdx = 1;
      } else {
        const firstAi = parsedLines.find(x => x && !x.is_user && x.name);
        const firstUser = parsedLines.find(x => x && x.is_user && x.name);
        if (firstAi) charName = firstAi.name;
        if (firstUser) userName = firstUser.name;
      }

      const msgLines = parsedLines.slice(startIdx).filter(x => x && (x.mes !== undefined || x.swipes));
      const archiveObj = {
        id: genId('arch'),
        characterId: '',
        groupId: '',
        title: `${charName} · ${cleanTitle}`,
        charName,
        userName,
        cssThemeId: '',
        customCss: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: msgLines.map((m, idx) => normalizeFloor(m, idx, charName, userName)),
      };
      if (jsonlChatVars) {
        archiveObj.chat_variables = jsonlChatVars;
      }
      return {
        targetCharacter: { name: charName, avatar: '' },
        targetGroup: defaultGroup && defaultGroup !== DEFAULT_GROUP_NAME ? defaultGroup : null,
        importedCharacterRegex: [],
        importedGlobalRegex: [],
        archive: archiveObj,
      };
    } catch (_) {
      // Not valid JSONL, treat as plain text below
    }
  }

  // Case 3: Plain text / Markdown
  return {
    targetCharacter: { name: '文本记录', avatar: '' },
    targetGroup: defaultGroup && defaultGroup !== DEFAULT_GROUP_NAME ? defaultGroup : null,
    importedCharacterRegex: [],
    importedGlobalRegex: [],
    archive: {
      id: genId('arch'),
      characterId: '',
      groupId: '',
      title: cleanTitle,
      charName: '文本记录',
      userName: fallbackUser,
      cssThemeId: '',
      customCss: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [
        {
          id: 'm_' + Date.now() + '_0',
          name: cleanTitle,
          is_user: false,
          send_date: new Date().toLocaleString('zh-CN'),
          swipe_id: 0,
          swipes: [rawContent],
          mes: rawContent,
        },
      ],
    },
  };
}

/* -------------------- Full & Config-Only Backup Merge / Replace -------------------- */

export function mergeVaultStates(current, incomingRaw) {
  const isConfigOnly = incomingRaw && incomingRaw.type === 'st_vault_config_backup';
  const merged = structuredClone(normalizeVaultState(current));
  const existingCotRules = normalizeCotRules(merged.settings?.cotRules);

  if (incomingRaw && incomingRaw.settings) {
    const incomingHasCotRules = Array.isArray(incomingRaw.settings.cotRules);
    let nextCotRules = existingCotRules;
    if (incomingHasCotRules) {
      const cotMap = new Map(existingCotRules.map(r => [r.id, r]));
      for (const r of normalizeCotRules(incomingRaw.settings.cotRules)) {
        cotMap.set(r.id, r);
      }
      nextCotRules = Array.from(cotMap.values());
    }
    merged.settings = {
      ...merged.settings,
      ...incomingRaw.settings,
      cotRules: nextCotRules,
      readerStyle: {
        ...(merged.settings?.readerStyle || DEFAULT_READER_STYLE),
        ...(incomingRaw.settings?.readerStyle || {}),
      },
    };
  }
  if (incomingRaw && typeof incomingRaw.readerBgImage === 'string' && incomingRaw.readerBgImage) {
    merged.readerBgImage = incomingRaw.readerBgImage;
  }

  // Normalize incoming (automatically migrates v1 backups to v2!)
  const incoming = isConfigOnly
    ? normalizeVaultState({ ...incomingRaw, version: incomingRaw.version || 2, characters: merged.characters, archives: [] })
    : normalizeVaultState(incomingRaw);

  // 1. Merge Characters & Groups (map incoming charId/groupId -> target charId/groupId)
  const charIdRemap = new Map();
  const groupIdRemap = new Map();

  for (const incChar of incoming.characters) {
    let targetChar = merged.characters.find(c => c.id === incChar.id || normKey(c.name) === normKey(incChar.name));
    if (!targetChar) {
      targetChar = structuredClone(incChar);
      merged.characters.push(targetChar);
      charIdRemap.set(incChar.id, targetChar.id);
      for (const g of incChar.groups) groupIdRemap.set(g.id, g.id);
    } else {
      charIdRemap.set(incChar.id, targetChar.id);
      if (incChar.avatar && !targetChar.avatar) targetChar.avatar = incChar.avatar;
      if (incChar.note && !targetChar.note) targetChar.note = incChar.note;
      if (incChar.pinned && !targetChar.pinned) {
        targetChar.pinned = true;
        targetChar.pinnedAt = incChar.pinnedAt || Date.now();
      }
      for (const g of incChar.groups) {
        if (g.isDefault) {
          groupIdRemap.set(g.id, targetChar.defaultGroupId);
        } else {
          const mappedGid = ensureCharacterGroup(targetChar, g.name);
          groupIdRemap.set(g.id, mappedGid);
        }
      }
    }
  }

  // 2. Merge Regex Groups
  const regexGroupRemap = new Map();
  for (const incRg of incoming.regexGroups) {
    const mappedCharId = incRg.bindType === 'character' ? (charIdRemap.get(incRg.characterId) || incRg.characterId) : null;
    const existing = merged.regexGroups.find(
      g => g.id === incRg.id || (g.bindType === incRg.bindType && g.characterId === mappedCharId && normKey(g.name) === normKey(incRg.name))
    );
    if (existing) {
      regexGroupRemap.set(incRg.id, existing.id);
    } else {
      const cloned = { ...incRg, characterId: mappedCharId };
      merged.regexGroups.push(cloned);
      regexGroupRemap.set(incRg.id, cloned.id);
    }
  }

  // 3. Merge Regex Rules (Global + Character Scoped)
  const ruleMap = new Map(merged.regexRules.map(r => [r.id, r]));
  for (const incRule of incoming.regexRules) {
    const mappedCharId = incRule.bindType === 'character' ? (charIdRemap.get(incRule.characterId) || incRule.characterId) : null;
    const mappedGroupId = incRule.groupId ? (regexGroupRemap.get(incRule.groupId) || null) : null;
    ruleMap.set(incRule.id, {
      ...incRule,
      characterId: mappedCharId,
      groupId: mappedGroupId,
    });
  }
  merged.regexRules = Array.from(ruleMap.values());

  // 4. Merge CSS Themes
  const themeMap = new Map(merged.cssThemes.map(t => [t.id, t]));
  for (const t of incoming.cssThemes) {
    themeMap.set(t.id, t);
  }
  merged.cssThemes = Array.from(themeMap.values());

  // 5. Merge Archives (unless config-only backup)
  if (!isConfigOnly) {
    const archMap = new Map(merged.archives.map(a => [a.id, a]));
    for (const a of incoming.archives) {
      const remapped = {
        ...a,
        characterId: charIdRemap.get(a.characterId) || a.characterId,
        groupId: groupIdRemap.get(a.groupId) || a.groupId,
      };
      if (archMap.has(remapped.id)) {
        const existing = archMap.get(remapped.id);
        if ((remapped.updatedAt || 0) >= (existing.updatedAt || 0)) {
          archMap.set(remapped.id, remapped);
        }
      } else {
        archMap.set(remapped.id, remapped);
      }
    }
    merged.archives = Array.from(archMap.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  // 6. Merge regex_group_locations memory table
  merged.regex_group_locations = {
    ...(merged.regex_group_locations || {}),
    ...(incoming.regex_group_locations || {}),
  };

  // 7. Merge lightweight Appearance Presets (reference IDs only, no binaries)
  const presetMap = new Map((merged.settings?.appearancePresets || []).map(p => [p.id, p]));
  for (const incPreset of (incoming.settings?.appearancePresets || [])) {
    presetMap.set(incPreset.id, incPreset);
  }
  merged.settings.appearancePresets = Array.from(presetMap.values());
  if (!merged.settings.defaultLightPresetId && incoming.settings?.defaultLightPresetId) {
    merged.settings.defaultLightPresetId = incoming.settings.defaultLightPresetId;
  }
  if (!merged.settings.defaultDarkPresetId && incoming.settings?.defaultDarkPresetId) {
    merged.settings.defaultDarkPresetId = incoming.settings.defaultDarkPresetId;
  }

  return normalizeVaultState(merged);
}

export function replaceVaultStates(current, incomingRaw) {
  if (incomingRaw && incomingRaw.type === 'st_vault_config_backup') {
    const base = normalizeVaultState(current);
    const nextSettings = {
      ...base.settings,
      ...(incomingRaw.settings || {}),
      readerStyle: {
        ...(base.settings?.readerStyle || DEFAULT_READER_STYLE),
        ...(incomingRaw.settings?.readerStyle || {}),
      },
    };
    const nextBgImage = typeof incomingRaw.readerBgImage === 'string' && incomingRaw.readerBgImage
      ? incomingRaw.readerBgImage
      : base.readerBgImage;
    const nextCss = Array.isArray(incomingRaw.cssThemes) && incomingRaw.cssThemes.length > 0
      ? incomingRaw.cssThemes
      : base.cssThemes;
    // Keep existing characters & archives; replace global regex & CSS & settings
    const existingCharRules = base.regexRules.filter(r => r.bindType === 'character');
    const incomingGlobalRules = Array.isArray(incomingRaw.regexRules)
      ? incomingRaw.regexRules.filter(r => r.bindType !== 'character')
      : base.regexRules.filter(r => r.bindType !== 'character');
    const existingCharGroups = base.regexGroups.filter(g => g.bindType === 'character');
    const incomingGlobalGroups = Array.isArray(incomingRaw.regexGroups)
      ? incomingRaw.regexGroups.filter(g => g.bindType !== 'character')
      : base.regexGroups.filter(g => g.bindType !== 'character');
    const nextLocations = (incomingRaw.regex_group_locations && typeof incomingRaw.regex_group_locations === 'object')
      ? incomingRaw.regex_group_locations
      : base.regex_group_locations;

    return normalizeVaultState({
      ...base,
      settings: nextSettings,
      readerBgImage: nextBgImage,
      cssThemes: nextCss,
      regexGroups: [...incomingGlobalGroups, ...existingCharGroups],
      regexRules: [...incomingGlobalRules, ...existingCharRules],
      regex_group_locations: nextLocations,
    });
  }
  return normalizeVaultState(incomingRaw);
}
