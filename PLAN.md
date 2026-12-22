# ST Vault 架构升级方案 (`PLAN.md`)

> 本文档基于现有 `web/storage.js`、`web/app.js` 与 `sillytavern-extension/st-vault-exporter/index.js` 设计，用于指导后续三阶段迭代开发。

---

## 一、新数据结构设计（Vault Schema v2 与向下兼容）

### 1.1 归档三级结构：`Character (角色) -> Group (分组) -> Archive (记录)`

将现有扁平的 `folders: string[]` 升级为以**角色**为核心的三级归档树：

```js
// Vault State v2 顶层结构
{
  type: "st_vault_full_backup",
  version: 2,
  updatedAt: 1766380000000,
  settings: {
    // 沿用现有 theme, surfaceEnabled, viewMode, defaultCssThemeId,
    // autoDirectOnImport, fallbackUserName, readerFontSize, opsCollapsed 等字段
  },
  characters: [
    {
      id: "char_1766380000_a1b2",
      name: "林栖",                  // 角色显示名（trim 后作为自动归类匹配键）
      avatar: "data:image/jpeg;...", // 角色头像缩略图（可空）
      defaultGroupId: "grp_def_char_1766380000_a1b2",
      groups: [
        {
          id: "grp_def_char_1766380000_a1b2",
          name: "默认分组",
          isDefault: true,           // 点进角色后默认直接展开可见，不可删除
          order: 0
        },
        {
          id: "grp_1766380001_c3d4",
          name: "雨夜支线",
          isDefault: false,
          order: 1
        }
      ],
      createdAt: 1766380000000,
      updatedAt: 1766380000000
    }
  ],
  archives: [
    {
      id: "arch_...",
      characterId: "char_1766380000_a1b2",      // 归属角色 ID（支持手动移动修改）
      groupId: "grp_def_char_1766380000_a1b2",  // 归属分组 ID（支持手动移动修改）
      title: "雨夜旧书店 · 支线存档",
      charName: "林栖",                          // 保留供 {{char}} 宏替换使用
      userName: "旅人",                          // 保留供 {{user}} 宏替换使用
      cssThemeId: "css_tavern_warm",
      customCss: "",
      createdAt: 1766380000000,
      updatedAt: 1766380000000,
      messages: [ /* 沿用现有楼层 Floor 结构 */ ]
    }
  ],
  regexGroups: [ /* 见 1.2 */ ],
  regexRules: [ /* 见 1.2 */ ],
  cssThemes: [ /* 沿用现有结构 */ ]
}
```

**归类与移动规则：**
- **自动归类**：导入或扩展推送记录时，按 `targetCharacter.name.trim()`（忽略大小写）查找已有角色；命中则复用（若新包带头像且原角色无头像则补全），未命中则自动新建角色及其 `默认分组`。若 `targetGroup` 为空，自动落入该角色的 `defaultGroupId`；若指定了新分组名，自动在该角色下创建或复用同名分组。
- **手动移动**：支持在归档设置/列表菜单中修改 `archive.characterId` 与 `archive.groupId`（跨分组或跨角色移动）。删除自定义分组时，该分组下所有记录自动安全回退到所属角色的 `默认分组`，不丢失任何文本。

---

### 1.2 正则管理结构：全局 vs 角色局部 + 分组管理（允许未分组）

采用统一 `regexRules` + `regexGroups` 表，用 `bindType` 与 `characterId` 清晰隔离作用域：

```js
// regexGroups 条目（正则分组，全局与各角色各自独立维护）
{
  id: "rgrp_...",
  name: "状态栏美化",
  bindType: "global" | "character", // 全局分组 或 角色局部正则分组
  characterId: null | "char_...",   // bindType === "global" 时为 null
  order: 0
}

// regexRules 条目
{
  id: "rx_...",
  name: "折叠思维链",
  findRegex: "/<thinking>([\\s\\S]*?)<\\/thinking>/gi",
  replaceString: "<details>...</details>",
  trimStrings: [],
  mode: "surface" | "direct",       // 表面处理 / 直接处理
  scope: "all" | "ai" | "user",     // 作用楼层范围
  enabled: true,                    // 独立开关
  bindType: "global" | "character", // 区分“全局正则”与“角色局部正则”
  characterId: null | "char_...",   // 仅 bindType === "character" 时绑定角色 ID
  groupId: null | "rgrp_...",       // null 表示“未分组”状态
  source: "manual" | "imported",    // 标识手动创建或随酒馆导入
  order: 0
}
```

**随附角色正则管理与执行管道：**
- **可独立开关 / 编辑 / 删除**：从酒馆随附导入的角色局部正则直接写入 `state.regexRules`（`bindType: "character"`, `characterId: targetChar.id`, `groupId: null` 未分组），按 `(characterId, findRegex, replaceString, scope)` 去重，避免同一角色多次推送产生重复规则；每条规则均为一等实体，支持单独开关、修改正则/替换式、调整顺序、拖入/移出正则分组与删除。
- **渲染执行顺序**：阅读某篇 `archive` 时，`getEffectiveRulesForArchive(archive)` 按顺序拼接：
  1. `bindType === "global"` 且 `enabled === true` 的全局正则；
  2. `bindType === "character"` 且 `characterId === archive.characterId` 且 `enabled === true` 的角色局部正则。

---

### 1.3 向下兼容旧版 v1 存档与备份迁移策略

在 `web/storage.js` 的 `normalizeVaultState(raw)` 入口统一检测 `(!raw.version || raw.version < 2 || !Array.isArray(raw.characters))`，自动执行无损迁移 `migrateV1ToV2(raw)`：

1. **老记录自动归入对应角色“默认分组”**：
   - 遍历所有旧 `raw.archives`，取 `charName = (arch.charName || '未命名角色').trim()`；
   - 按 `charName` 创建或复用 `Character` 对象（自动生成 `isDefault: true` 的 `默认分组`）；
   - 将每条老记录的 `characterId` 指向该角色、`groupId` 指向该角色的 `defaultGroupId`（100% 保留所有楼层与分支，不丢数据）；
   - 若老记录有 `arch.charAvatar` 且角色尚无头像，自动迁移至 `character.avatar`。
2. **旧正则与旧 `snapshotRegex` 提升**：
   - 旧 `raw.regexRules` 全部补充 `bindType: "global"`, `characterId: null`, `groupId: null`（未分组）；
   - 若旧记录存在非空 `arch.snapshotRegex`，将其标准化并提升到 `state.regexRules` 中，标记 `bindType: "character"`, `characterId: char.id`, `groupId: null`, `source: "imported"`（按特征去重），从而立刻获得独立开关、编辑、分组与删除能力。
3. **旧版备份导入兼容**：
   - `mergeVaultStates` 与 `replaceVaultStates` 在合并/还原前先对传入 JSON 调用 `normalizeVaultState`，确保旧版 v1 的 `.stvault.json` 与 `.stbox.json` 备份文件均可无缝导入新版。

---

## 二、酒馆扩展与 App 通信 JSON 协议（v2）

传输通道保持兼容：情况 A（`POST http://127.0.0.1:9527/api/import`）与情况 B（回退下载 `.stbox.json`）使用完全一致的 JSON 结构：

```json
{
  "type": "st_vault_package",
  "version": 2,
  "exportedAt": "2026-12-22T10:59:00.000Z",
  "title": "自定义记录名称（留空则由扩展按 角色名·楼层摘要 自动生成）",
  "targetCharacter": {
    "name": "林栖",
    "avatar": "data:image/jpeg;base64,..."
  },
  "targetGroup": null,
  "userName": "旅人",
  "selectedFloors": [3, 4, 5, 8],
  "messages": [
    {
      "floorIndex": 3,
      "name": "林栖",
      "is_user": false,
      "send_date": "2026-12-22 10:30",
      "swipe_id": 0,
      "swipes": ["..."],
      "mes": "...",
      "extra": { "reasoning": "..." }
    }
  ],
  "characterRegex": [
    {
      "id": "st_script_uuid",
      "scriptName": "角色专属状态栏",
      "findRegex": "/\\[状态栏:([\\s\\S]*?)\\]/g",
      "replaceString": "<div class=\"st-status-card\">$1</div>",
      "trimStrings": [],
      "placement": [2],
      "disabled": false,
      "markdownOnly": true,
      "promptOnly": false
    }
  ]
}
```

### 字段说明与严格正则过滤机制

| 字段 | 必填 | 说明 |
| :--- | :---: | :--- |
| `title` | 是 | 用户在扩展中填写的自定义记录名称；若为空则自动生成 `${charName} · 已选 ${N} 楼 (${日期})` |
| `targetCharacter` | 是 | `{ name, avatar }`，默认取 `ctx.name2` 与头像缩略图，支持用户在扩展内覆盖目标角色名 |
| `targetGroup` | 否 | 目标分组名称；留空 / `null` / 缺省时，App 自动归入该角色的「默认分组」 |
| `userName` | 否 | 当前人设名 `ctx.name1`，供 `{{user}}` 宏替换 |
| `selectedFloors` | 是 | 勾选的楼层号数组（1-based，升序），用于标识导出范围及推送后可选精准删除 |
| `messages` | 是 | 仅包含 `selectedFloors` 对应的楼层消息数组，按 `selectedFloors` 顺序排列 |
| `characterRegex` | 否 | **仅限当前角色卡的局部正则**数组 |

**过滤酒馆全局正则与预设正则的方法（严防污染）：**
- **禁止读取** `ctx.extensionSettings?.regex`（此为酒馆全局正则）。
- **禁止读取**任何预设配置路径（如 `ctx.chatCompletionSettings?.extensions?.regex_scripts`、`oai_settings` 或酒馆内置聚合函数 `getRegexScripts()`，这些来源会混入预设正则与全局正则）。
- **唯一采集源**：仅直接读取当前激活角色卡对象上的局部正则字段：
  ```js
  function collectCharacterScopedRegexOnly(ctx) {
    const charObj = ctx.characters?.[ctx.characterId];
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
  }
  ```
- **App 端协议兼容**：`parseArchiveFromContent` 同时兼容 `version: 2`（读 `targetCharacter`、`targetGroup`、`characterRegex`）与旧版 `version: 1`（读 `charName`、`folder`、`snapshotRegex`）。

---

## 三、分阶段改动文件清单

### 阶段 1：数据层、三级分类迁移与正则分组模型
- `web/storage.js`
  - 升级 `version: 2` Schema 与 `createInitialState()`；
  - 实现 `migrateV1ToV2(raw)` 并在 `normalizeVaultState()` 自动触发；
  - 新增角色/分组增删改、归档移动（`moveArchive`）与角色局部正则合并去重逻辑；
  - 更新 `parseArchiveFromContent()` 适配 v2 协议，更新 `mergeVaultStates()` / `replaceVaultStates()` 合并 `characters` 与 `regexGroups`。
- `web/engine.js`
  - 扩展 `normalizeImportedRegexRules()` 支持注入 `bindType`、`characterId`、`groupId`、`source` 字段。
- `web/presets.js`
  - 将示例数据与默认全局正则补齐 v2 结构字段（`characters`、默认分组、`bindType: 'global'`、`groupId: null`）。

### 阶段 2：酒馆导出扩展升级
- `sillytavern-extension/st-vault-exporter/index.js`
  - 扩展面板新增：自定义记录名输入框、目标角色输入框（默认当前角色）、目标分组输入框（留空为默认分组）、楼层多选/区间勾选器；
  - 替换 `collectActiveStRegexScripts` 为仅读取 `charObj.data.extensions.regex_scripts` 的局部正则采集函数，彻底排除全局与预设正则；
  - 构造并发送 v2 协议 JSON；推送后可选删除逻辑改为按 `selectedFloors` 倒序精准移除勾选楼层。
- `sillytavern-extension/st-vault-exporter/style.css`
  - 新增楼层勾选列表与表单分组紧凑布局样式。
- `sillytavern-extension/st-vault-exporter/manifest.json`
  - 版本号更新至 `2.0.0`。

### 阶段 3：阅读器三级导航与正则分组管理新 UI
- `web/index.html`
  - 归档库侧栏重构为「角色列表 -> 角色内分组（默认分组直接展开）-> 记录列表」层级结构，并补充新建角色/分组与记录移动入口；
  - 正则工坊页新增「全局正则 / 角色局部正则（按角色筛选）」顶部切换栏，以及正则分组折叠区与「未分组」区域。
- `web/app.js`
  - 实现三级导航视图状态机（角色视图 <-> 角色分组详情 <-> 阅读器）、记录手动移动弹窗、分组新建/重命名/删除；
  - 重写 `getEffectiveRulesForArchive()`（全局 + 当前角色局部正则）；
  - 实现正则工坊的全局/角色局部双视图、正则分组管理，以及导入角色局部正则的独立开关、编辑、移动分组与删除交互；
  - 更新「备份/传输」统计面板展示角色数、全局/角色局部正则数。
- `web/styles.css`
  - 新增角色卡片、默认展开分组面板、自定义分组手风琴、正则分组容器样式及移动端单列钻取适配。
