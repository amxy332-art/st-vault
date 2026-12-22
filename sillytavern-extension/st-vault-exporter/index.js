/* ==========================================================================
   SillyTavern Third-Party Extension: ST Vault Exporter v2.0.0 (酒馆归档箱联动)
   放入路径: SillyTavern/public/scripts/extensions/third-party/st-vault-exporter/
   升级特性:
   1. 严格仅抓取当前角色卡局部正则 (charObj.data.extensions.regex_scripts)，
      彻底过滤酒馆全局正则与预设正则，并在保存弹窗中支持核对与勾选。
   2. 可拖动悬浮球（扩展设置提供显示开关，自动记忆位置），点击唤起可视化选楼保存面板。
   3. 保存面板展示楼层号、发言人与摘要，默认自动选中最新一层；支持保存前命名、选分组。
   4. 输出 PLAN.md 定义的 v2 协议 JSON；推送/导出均给出明确 Toast 结果与失败原因反馈。
   ========================================================================== */

(() => {
  const EXT_KEY = 'st_vault_exporter';
  const DEFAULT_SETTINGS = {
    endpoint: 'http://127.0.0.1:9527',
    defaultGroup: '',
    recentGroups: [],
    showFloatingBall: true,
    floatPos: null, // { left, top }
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
    return clean.length > 52 ? clean.slice(0, 52) + '…' : clean;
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

    // Remove in descending index order to avoid shifting indices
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
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
      notify('error', '当前没有打开的聊天记录，或对话为空');
      return;
    }

    const cfg = getSettings();
    const chat = ctx.chat;
    const total = chat.length;
    const charName = ctx.name2 || 'Character';
    const userName = ctx.name1 || 'User';
    const capturedRegex = collectCharacterScopedRegexOnly(ctx);
    const defaultTitle = `${charName} · ${new Date().toLocaleDateString('zh-CN')}`;

    let backdrop = document.getElementById('stv-modal-backdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'stv-modal-backdrop';
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeArchiveModal();
      });
    }

    // Default: auto-select ONLY the latest floor (total - 1)
    const selectedSet = new Set([total - 1]);
    const selectedRegexIdx = new Set(capturedRegex.map((_, i) => i));

    const recentGroupsHtml = (cfg.recentGroups || [])
      .map(g => `<option value="${escapeHtml(g)}"></option>`)
      .join('');

    const floorsHtml = chat.map((m, idx) => {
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
    }).join('');

    const regexHtml = capturedRegex.length > 0
      ? capturedRegex.map((r, i) => `
          <label class="stv-regex-row">
            <input type="checkbox" class="stv-rx-chk" data-rx-idx="${i}" checked />
            <span>${escapeHtml(r.scriptName)}</span>
          </label>
        `).join('')
      : `<div style="color:#8f96a3; padding:2px 0;">当前角色卡未绑定启用的局部正则（已自动过滤全局与预设正则）</div>`;

    backdrop.innerHTML = `
      <div class="stv-modal" role="dialog" aria-modal="true">
        <div class="stv-modal-header">
          <h3>保存到酒馆归档箱 (ST Vault)</h3>
          <button type="button" class="stv-close-btn" id="stv-m-close" aria-label="关闭">✕</button>
        </div>

        <div class="stv-modal-body">
          <div class="stv-field">
            <label for="stv-m-title">记录名称</label>
            <input id="stv-m-title" class="stv-input" type="text" value="${escapeHtml(defaultTitle)}" placeholder="输入本次归档的记录名称" />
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

          <!-- Visual Floor Picker -->
          <div class="stv-section-box">
            <div class="stv-section-bar">
              <span>选择楼层：<strong id="stv-m-count">已选 1 / 共 ${total} 楼</strong></span>
              <div class="stv-quick-pills">
                <button type="button" class="stv-pill-btn" id="stv-q-latest">仅最新楼</button>
                <button type="button" class="stv-pill-btn" id="stv-q-last5">最近5楼</button>
                <button type="button" class="stv-pill-btn" id="stv-q-all">全选</button>
                <button type="button" class="stv-pill-btn" id="stv-q-none">清空</button>
              </div>
            </div>
            <div class="stv-floor-list" id="stv-m-floor-list">${floorsHtml}</div>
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
    // Scroll to bottom so the auto-selected latest floor is immediately in view
    floorListEl.scrollTop = floorListEl.scrollHeight;

    const refreshSelectionUi = () => {
      backdrop.querySelector('#stv-m-count').textContent = `已选 ${selectedSet.size} / 共 ${total} 楼`;
      floorListEl.querySelectorAll('.stv-floor-item').forEach(row => {
        const idx = Number(row.dataset.floorIdx);
        const isChecked = selectedSet.has(idx);
        row.classList.toggle('checked', isChecked);
        const chk = row.querySelector('.stv-floor-chk');
        if (chk) chk.checked = isChecked;
      });
    };

    floorListEl.querySelectorAll('.stv-floor-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.idx);
        if (chk.checked) selectedSet.add(idx);
        else selectedSet.delete(idx);
        refreshSelectionUi();
      });
    });

    backdrop.querySelector('#stv-q-latest').addEventListener('click', () => {
      selectedSet.clear();
      selectedSet.add(total - 1);
      refreshSelectionUi();
      floorListEl.scrollTop = floorListEl.scrollHeight;
    });

    backdrop.querySelector('#stv-q-last5').addEventListener('click', () => {
      selectedSet.clear();
      for (let i = Math.max(0, total - 5); i < total; i++) selectedSet.add(i);
      refreshSelectionUi();
      floorListEl.scrollTop = floorListEl.scrollHeight;
    });

    backdrop.querySelector('#stv-q-all').addEventListener('click', () => {
      selectedSet.clear();
      for (let i = 0; i < total; i++) selectedSet.add(i);
      refreshSelectionUi();
    });

    backdrop.querySelector('#stv-q-none').addEventListener('click', () => {
      selectedSet.clear();
      refreshSelectionUi();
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

  /* -------------------- Draggable Floating Ball -------------------- */
  function syncFloatingBallVisibility() {
    const ball = document.getElementById('stv-float-ball');
    if (!ball) return;
    const cfg = getSettings();
    ball.classList.toggle('hidden', !cfg.showFloatingBall);
  }

  function mountFloatingBall() {
    if (document.getElementById('stv-float-ball')) {
      syncFloatingBallVisibility();
      return;
    }

    const cfg = getSettings();
    const ball = document.createElement('div');
    ball.id = 'stv-float-ball';
    ball.title = '酒馆归档箱：点击打开选楼保存弹窗，可拖动位置';
    ball.textContent = '归档';

    if (cfg.floatPos && typeof cfg.floatPos.left === 'number' && typeof cfg.floatPos.top === 'number') {
      const clampedLeft = Math.min(Math.max(8, cfg.floatPos.left), window.innerWidth - 54);
      const clampedTop = Math.min(Math.max(8, cfg.floatPos.top), window.innerHeight - 54);
      ball.style.left = `${clampedLeft}px`;
      ball.style.top = `${clampedTop}px`;
      ball.style.right = 'auto';
      ball.style.bottom = 'auto';
    }

    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;
    let moved = false;

    ball.addEventListener('pointerdown', (e) => {
      pointerId = e.pointerId;
      ball.setPointerCapture(pointerId);
      const rect = ball.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      moved = false;
      ball.classList.add('dragging');
    });

    ball.addEventListener('pointermove', (e) => {
      if (pointerId !== e.pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
        moved = true;
      }
      if (!moved) return;
      const nextLeft = Math.min(Math.max(8, origLeft + dx), window.innerWidth - 54);
      const nextTop = Math.min(Math.max(8, origTop + dy), window.innerHeight - 54);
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

      if (moved) {
        const rect = ball.getBoundingClientRect();
        saveSettings({ floatPos: { left: Math.round(rect.left), top: Math.round(rect.top) } });
      } else {
        openArchiveModal();
      }
    };

    ball.addEventListener('pointerup', endDrag);
    ball.addEventListener('pointercancel', endDrag);

    document.body.appendChild(ball);
    syncFloatingBallVisibility();
  }

  /* -------------------- Extension Settings Drawer & Wand Menu -------------------- */
  function mountExtensionUi() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (container && !document.getElementById('st_vault_exporter_panel')) {
      const cfg = getSettings();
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
              <span>显示可拖动归档悬浮球（点击快捷选楼保存）</span>
            </label>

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
