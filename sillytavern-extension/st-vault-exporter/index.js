/* ==========================================================================
   SillyTavern Third-Party Extension: ST Vault Exporter v2.1.0 (酒馆归档箱联动)
   放入路径: SillyTavern/public/scripts/extensions/third-party/st-vault-exporter/
   升级特性:
   1. 严格仅抓取当前角色卡局部正则 (charObj.data.extensions.regex_scripts)，
      彻底过滤酒馆全局正则与预设正则，并在保存弹窗中支持核对与勾选。
   2. 磨砂半透明贴边吸附小尺寸悬浮书签按钮（静置降低透明度，不遮挡阅读），
      并支持日间纸质风 / 夜间低眩光风 / 跟随酒馆主题三态切换与高对比度输入框。
   3. 完整读取 SillyTavern 全量 ctx.chat 数组，支持分页加载更早楼层与楼层号直达跳转。
   4. 记录名称输入框默认留空（默认名称仅作 placeholder 提示），留空保存时自动回退。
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
    showFloatingBall: true,
    floatPos: null, // { edge: 'left'|'right', top: number } (also compatible with legacy { left, top })
    panelTheme: 'auto', // 'light' | 'dark' | 'auto'
    includeRegexSnapshot: true,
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

  /**
   * STRICT Character-Scoped Regex Collector:
   * ONLY reads `charObj.data.extensions.regex_scripts` on the active character card.
   * Explicitly excludes SillyTavern global regex (`ctx.extensionSettings.regex`)
   * and preset regex (`chatCompletionSettings` / `oai_settings` / aggregated helpers).
   */
  function collectCharacterScopedRegexOnly(ctx) {
    try {
      const charObj = ctx?.characters?.[ctx.characterId];
      const scoped = charObj?.data?.extensions?.regex_scripts;
      if (!Array.isArray(scoped)) return [];
      return scoped
        .filter(r => r && typeof r === 'object' && r.findRegex && !r.disabled)
        .map(r => ({
          id: r.id,
          scriptName: r.scriptName || '角色局部正则',
          findRegex: r.findRegex,
          replaceString: r.replaceString ?? '',
          trimStrings: Array.isArray(r.trimStrings) ? r.trimStrings : [],
          placement: Array.isArray(r.placement) ? r.placement : [2],
          disabled: Boolean(r.disabled),
          markdownOnly: Boolean(r.markdownOnly),
          promptOnly: Boolean(r.promptOnly),
        }));
    } catch (e) {
      console.warn('[ST Vault] Failed to read character-scoped regex:', e);
      return [];
    }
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

  function rememberRecentGroup(groupName) {
    const clean = String(groupName || '').trim();
    if (!clean || clean === '默认分组') return;
    const cfg = getSettings();
    const next = [clean, ...(Array.isArray(cfg.recentGroups) ? cfg.recentGroups : []).filter(g => g !== clean)].slice(0, 12);
    saveSettings({ recentGroups: next });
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
      return {
        floorIndex: idx + 1,
        name: m.name || (m.is_user ? userName : charName),
        is_user: Boolean(m.is_user),
        send_date: m.send_date || '',
        swipe_id: typeof m.swipe_id === 'number' ? m.swipe_id : 0,
        swipes: Array.isArray(m.swipes) && m.swipes.length > 0 ? m.swipes : [m.mes || ''],
        mes: m.mes || '',
        extra: m.extra && m.extra.reasoning ? { reasoning: m.extra.reasoning } : undefined,
      };
    });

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
      characterRegex: cfg.includeRegexSnapshot ? (selectedRegexList || []) : [],
    };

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
      rememberRecentGroup(payload.targetGroup);

      const groupLabel = payload.targetGroup || '默认分组';
      const rxCount = payload.characterRegex.length;

      if (forceFileDownload) {
        const fname = triggerFileDownload(payload);
        notify(
          'success',
          `已导出归档包「${fname}」（${payload.targetCharacter.name} / ${groupLabel}，${payload.messages.length} 楼，角色局部正则 ${rxCount} 条）`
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
          `已直传归档箱 App：「${payload.title}」→ ${payload.targetCharacter.name}/${groupLabel}（${payload.messages.length} 楼，角色局部正则 ${rxCount} 条）`
        );
        closeArchiveModal();
        await maybeRemoveSelectedFloors(ctx, sortedZeroBased);
      } catch (netErr) {
        console.warn('[ST Vault] Local App push failed, falling back to file download:', netErr);
        const fname = triggerFileDownload(payload);
        notify(
          'warning',
          `直传本机 App 失败（${netErr.message || '请确认 App 内已开启本地接收端口'}），已自动回退导出文件「${fname}」`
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
    const capturedRegex = collectCharacterScopedRegexOnly(ctx);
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

    // Default: auto-select ONLY the latest floor (total - 1)
    const selectedSet = new Set([total - 1]);
    const selectedRegexIdx = new Set(capturedRegex.map((_, i) => i));

    // Lightweight pagination window: render latest FLOOR_PAGE_SIZE floors first,
    // allow loading earlier batches or jumping directly to any floor #1..total.
    let visibleStartIdx = Math.max(0, total - FLOOR_PAGE_SIZE);

    const recentGroupsHtml = (cfg.recentGroups || [])
      .map(g => `<option value="${escapeHtml(g)}"></option>`)
      .join('');

    const regexHtml = capturedRegex.length > 0
      ? capturedRegex.map((r, i) => `
          <label class="stv-regex-row">
            <input type="checkbox" class="stv-rx-chk" data-rx-idx="${i}" checked />
            <span>${escapeHtml(r.scriptName)}</span>
          </label>
        `).join('')
      : `<div class="stv-regex-empty">当前角色卡未绑定启用的局部正则（已自动过滤全局与预设正则）</div>`;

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
              <input id="stv-m-char" class="stv-input" type="text" value="${escapeHtml(charName)}" placeholder="角色名" />
            </div>
            <div class="stv-field">
              <label for="stv-m-group">目标保存分组（留空 = 默认分组）</label>
              <input id="stv-m-group" class="stv-input" type="text" list="stv-recent-groups" value="${escapeHtml(cfg.defaultGroup || '')}" placeholder="默认分组" />
              <datalist id="stv-recent-groups">${recentGroupsHtml}</datalist>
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

          <!-- Captured Character-Scoped Regex Summary & Checklist -->
          <div class="stv-section-box">
            <div class="stv-section-bar">
              <span>当前角色卡局部正则：<strong>${capturedRegex.length} 条</strong>（已排除全局/预设）</span>
              <label style="display:flex; align-items:center; gap:5px; cursor:pointer;">
                <input type="checkbox" id="stv-m-inc-rx" ${cfg.includeRegexSnapshot ? 'checked' : ''} />
                <span>随附导入</span>
              </label>
            </div>
            <div class="stv-regex-list" id="stv-m-rx-list" style="display:${cfg.includeRegexSnapshot ? 'flex' : 'none'};">
              ${regexHtml}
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

    const floorListEl = backdrop.querySelector('#stv-m-floor-list');
    const countEl = backdrop.querySelector('#stv-m-count');
    const rangeHintEl = backdrop.querySelector('#stv-range-hint');

    const buildFloorRowHtml = (idx) => {
      const m = chat[idx];
      const checked = selectedSet.has(idx);
      const speaker = m.name || (m.is_user ? userName : charName);
      const roleTag = m.is_user ? '用户' : 'AI';
      return `
        <label class="stv-floor-item ${checked ? 'checked' : ''}" data-floor-idx="${idx}">
          <input type="checkbox" class="stv-floor-chk" data-idx="${idx}" ${checked ? 'checked' : ''} />
          <div class="stv-floor-meta">
            <div class="stv-floor-top">
              <span class="stv-floor-num">#${idx + 1}</span>
              <span>${escapeHtml(speaker)}</span>
              <span class="stv-role-tag">${roleTag}</span>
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

    // Initial render scrolled to latest floor
    renderFloorWindow({ scrollToBottom: true });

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
    });

    rxListEl.querySelectorAll('.stv-rx-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.rxIdx);
        if (chk.checked) selectedRegexIdx.add(idx);
        else selectedRegexIdx.delete(idx);
      });
    });

    const collectModalParams = () => ({
      customTitle: backdrop.querySelector('#stv-m-title').value,
      fallbackTitle: defaultTitle,
      targetCharName: backdrop.querySelector('#stv-m-char').value,
      targetGroup: backdrop.querySelector('#stv-m-group').value,
      selectedFloorIndices: Array.from(selectedSet),
      selectedRegexList: rxToggle.checked
        ? capturedRegex.filter((_, i) => selectedRegexIdx.has(i))
        : [],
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
              <span>默认随附当前角色卡局部正则（已排除全局与预设正则）</span>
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
