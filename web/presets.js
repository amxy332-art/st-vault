/* ==========================================================================
   ST Vault — Built-in Regex Rules, CSS Presets & Initial Sample Archive
   ========================================================================== */

export const DEFAULT_REGEX_RULES = [
  {
    id: 'rx_cot_fold',
    name: '折叠思维链 (<thinking> / <cot>)',
    findRegex: '/<(?:thinking|cot|thought)>([\\s\\S]*?)<\\/(?:thinking|cot|thought)>/gi',
    replaceString: '<details class="st-cot"><summary>思维链推导（点击展开）</summary><div class="st-cot-body">$1</div></details>',
    trimStrings: [],
    mode: 'surface',
    scope: 'ai',
    enabled: false,
  },
  {
    id: 'rx_status_bar',
    name: '酒馆状态栏标签美化 ([状态|地点|好感])',
    findRegex: '/\\[状态栏\\s*\\|\\s*地点[:：]([^|\\]]+)\\|\\s*时间[:：]([^|\\]]+)\\|\\s*心境[:：]([^\\]]+)\\]/g',
    replaceString: '<div class="st-status-card"><div class="st-status-item"><span class="k">地点</span><span class="v">$1</span></div><div class="st-status-item"><span class="k">时间</span><span class="v">$2</span></div><div class="st-status-item"><span class="k">心境</span><span class="v">$3</span></div></div>',
    trimStrings: [],
    mode: 'surface',
    scope: 'ai',
    enabled: true,
  },
  {
    id: 'rx_direct_strip_cot',
    name: '永久剥离思维链（省空间清洗）',
    findRegex: '/<(?:thinking|cot|thought)>[\\s\\S]*?<\\/(?:thinking|cot|thought)>\\s*/gi',
    replaceString: '',
    trimStrings: [],
    mode: 'direct',
    scope: 'ai',
    enabled: false,
  },
  {
    id: 'rx_direct_strip_ooc',
    name: '永久清理末尾 OOC 括号备注',
    findRegex: '/\\n*\\(OOC[:：][\\s\\S]*?\\)\\s*$/gi',
    replaceString: '',
    trimStrings: [],
    mode: 'direct',
    scope: 'all',
    enabled: true,
  },
];

export const DEFAULT_CSS_THEMES = [
  {
    id: 'css_tavern_warm',
    name: '纸质书温润阅读（默认推荐）',
    css: `/* 动作与心理描写（克制柔和） */
:where(.st-em) {
  font-style: normal;
  opacity: 0.78;
}

/* 对话台词高亮（日间低饱和暗绯红 / 夜间柔砖红，随外观面板联动） */
:where(.st-quote) {
  color: var(--reader-quote-color, #9c3d38);
  font-weight: 500;
}

/* 思维链折叠栏 */
:where(details.st-cot) {
  margin: 0 0 12px;
  border: 1px solid var(--border-subtle, rgba(140, 130, 120, 0.22));
  background: rgba(128, 128, 138, 0.07);
  border-radius: 8px;
  font-size: 0.86em;
  line-height: 1.65;
  overflow: hidden;
}
:where(details.st-cot summary) {
  padding: 6px 11px;
  cursor: pointer;
  color: var(--text-secondary, #8c96a6);
  font-weight: 600;
  user-select: none;
}
:where(details.st-cot .st-cot-body) {
  padding: 8px 12px 10px;
  border-top: 1px dashed var(--border-subtle, rgba(140, 130, 120, 0.2));
  opacity: 0.82;
  font-size: 0.94em;
  line-height: 1.65;
  white-space: pre-wrap;
}

/* 内置状态栏卡片 */
:where(.st-status-card) {
  margin-top: 12px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px;
  padding: 10px 12px;
  background: rgba(128, 128, 138, 0.08);
  border: 1px solid var(--border-subtle, rgba(140, 130, 120, 0.22));
  border-radius: 9px;
  font-size: 0.84em;
  line-height: 1.5;
}
:where(.st-status-item) {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
:where(.st-status-item .k) {
  font-size: 0.88em;
  color: var(--reader-quote-color, #9c3d38);
  opacity: 0.88;
  letter-spacing: 0.04em;
}
:where(.st-status-item .v) {
  font-weight: 600;
}`,
  },
  {
    id: 'css_light_novel',
    name: '纸质轻小说排版（衬线字体）',
    css: `.st-msg {
  font-family: "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", Georgia, serif;
  font-size: 16px;
  line-height: 1.9;
  letter-spacing: 0.02em;
}
.st-msg > p {
  text-indent: 2em;
  margin-bottom: 0.75em;
}
.st-em {
  font-style: italic;
  opacity: 0.82;
}
.st-quote {
  color: #e29b5c;
}
details.st-cot {
  display: none; /* 纯享阅读直接隐藏思维链 */
}
.st-status-card {
  margin-top: 10px;
  padding: 8px 12px;
  border-top: 1px solid rgba(180, 160, 130, 0.3);
  border-bottom: 1px solid rgba(180, 160, 130, 0.3);
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  font-size: 12px;
  opacity: 0.85;
}
.st-status-item .k::after { content: "："; }`,
  },
  {
    id: 'css_amber_terminal',
    name: '琥珀档案终端风',
    css: `.st-msg {
  font-family: "JetBrains Mono", "PingFang SC", monospace;
  font-size: 14px;
  line-height: 1.7;
}
.st-quote {
  color: #f6bd60;
  background: rgba(246, 189, 96, 0.08);
  padding: 0 3px;
  border-radius: 3px;
}
.st-em {
  color: #84a59d;
  font-style: normal;
}
details.st-cot {
  border: 1px solid rgba(132, 165, 157, 0.35);
  background: rgba(20, 26, 25, 0.65);
  border-radius: 4px;
  padding: 4px 8px;
  margin-bottom: 10px;
  font-size: 12px;
}
.st-status-card {
  margin-top: 10px;
  border: 1px solid rgba(246, 189, 96, 0.35);
  background: rgba(246, 189, 96, 0.06);
  padding: 8px 10px;
  border-radius: 4px;
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
}`,
  },
];

export const SANDBOX_SAMPLE_TEXT = `<thinking>
用户（{{user}}）刚刚推开了旧书店的后门，{{char}}需要表现出一点意外但迅速掩饰过去的镇定。
检查状态栏输出格式。
</thinking>
*雨声被厚重的橡木门隔绝在身后，柜台上的黄铜台灯发出轻微的电流嗡鸣。{{char}}合上手中那本没有封皮的账册，抬起眼看向浑身湿透的{{user}}。*

“我还以为今晚不会有客人了，{{user}}。” *她将一杯刚温好的红茶推到桌沿，指尖在杯壁上轻轻叩了一下。* “把外套挂在火炉边吧，你要找的那份旧档案我留下来了。”

[状态栏 | 地点：钟楼旧书店 | 时间：深夜 23:40 | 心境：平静中带着一丝警觉]
(OOC: 这里是一条测试备注，点击【执行直接处理】可永久清除本行)`;

export function createSampleArchive() {
  return {
    id: 'arch_demo_01',
    title: '雨夜旧书店 · 支线存档（示例）',
    folder: '示例归档',
    charName: '林栖',
    userName: '旅人',
    charAvatar: '',
    userAvatar: '',
    cssThemeId: 'css_tavern_warm',
    customCss: '',
    snapshotRegex: [],
    createdAt: Date.now() - 3600 * 1000,
    updatedAt: Date.now(),
    messages: [
      {
        id: 'm_1',
        name: '林栖',
        is_user: false,
        send_date: '2026-12-21 23:35',
        swipe_id: 0,
        swipes: [
          `<thinking>\n开场铺垫：雨夜旧书店打烊前，等待{{user}}到来。\n</thinking>\n*玻璃窗外的雨丝被街灯映成细碎的琥珀色。{{char}}站在梯子旁整理最顶层的旧卷宗，听见门铃轻响时动作顿了半秒。*\n\n“已经打烊了……啊，是你啊，{{user}}。”\n\n[状态栏 | 地点：钟楼旧书店 | 时间：深夜 23:35 | 心境：略感意外]`,
          `*炉火噼啪作响，{{char}}头也没抬地翻过一页书。*\n\n“比约定的时间晚了十分钟，{{user}}。外面的雨很大？”\n\n[状态栏 | 地点：钟楼旧书店火炉旁 | 时间：深夜 23:35 | 心境：从容等待]`,
        ],
        mes: `<thinking>\n开场铺垫：雨夜旧书店打烊前，等待{{user}}到来。\n</thinking>\n*玻璃窗外的雨丝被街灯映成细碎的琥珀色。{{char}}站在梯子旁整理最顶层的旧卷宗，听见门铃轻响时动作顿了半秒。*\n\n“已经打烊了……啊，是你啊，{{user}}。”\n\n[状态栏 | 地点：钟楼旧书店 | 时间：深夜 23:35 | 心境：略感意外]`,
      },
      {
        id: 'm_2',
        name: '旅人',
        is_user: true,
        send_date: '2026-12-21 23:38',
        swipe_id: 0,
        swipes: [
          `*收起滴水的黑伞靠在门边，从怀里取出那枚生锈的铜钥匙放在柜台上。*\n\n“抱歉来晚了。上次说的那箱不便留在外面的记录，我已经全部带出来了。”`,
        ],
        mes: `*收起滴水的黑伞靠在门边，从怀里取出那枚生锈的铜钥匙放在柜台上。*\n\n“抱歉来晚了。上次说的那箱不便留在外面的记录，我已经全部带出来了。”`,
      },
      {
        id: 'm_3',
        name: '林栖',
        is_user: false,
        send_date: '2026-12-21 23:40',
        swipe_id: 0,
        swipes: [SANDBOX_SAMPLE_TEXT],
        mes: SANDBOX_SAMPLE_TEXT,
      },
    ],
  };
}
