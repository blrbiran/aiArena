import type { Language } from "./i18n.ts";

export interface NavigationText {
  readonly navNewMatch: string;
  readonly navHistory: string;
  readonly navLeaderboard: string;
  readonly practiceEyebrow: string;
  readonly practiceTitle: string;
  readonly practiceBody: string;
  readonly practiceStart: string;
  readonly practiceSettings: string;
  readonly practiceLocalNote: string;
  readonly historyPageEyebrow: string;
  readonly historyPageTitle: string;
  readonly historyPageLede: string;
  readonly historyJobsEyebrow: string;
  readonly historyJobsTitle: string;
  readonly historyJobsHint: string;
  readonly historyJobsEmpty: string;
  readonly historyAdvancedImportLabel: string;
  readonly historyAdvancedImportHint: string;
  readonly watchReplay: string;
  readonly watchLoading: string;
  readonly newMatchEyebrow: string;
  readonly newMatchTitle: string;
  readonly newMatchLede: string;
  readonly newMatchChoiceAria: string;
  readonly newMatchOfflineChoice: string;
  readonly newMatchApprovedChoice: string;
  readonly newMatchApprovedEyebrow: string;
  readonly newMatchApprovedTitle: string;
  readonly newMatchApprovedHint: string;
  readonly newMatchSelectPlaceholder: string;
  readonly newMatchStarted: string;
}

export const NAVIGATION_MESSAGES: Readonly<
  Record<Language, NavigationText>
> = Object.freeze({
  en: Object.freeze({
    navNewMatch: "New match",
    navHistory: "History",
    navLeaderboard: "Leaderboard",
    practiceEyebrow: "Instant start",
    practiceTitle: "Offline practice",
    practiceBody:
      "Run a deterministic local match against the built-in script tanks right now. No provider, network, account, or model call is used.",
    practiceStart: "Start offline practice",
    practiceSettings: "Practice settings",
    practiceLocalNote:
      "Runs the built-in local script simulation and saves to local History automatically; no provider, network, or model call is used.",
    historyPageEyebrow: "Saved matches",
    historyPageTitle: "History",
    historyPageLede:
      "Track saved jobs, pause or resume where allowed, watch completed matches directly, download exports, or view a completed match scorecard. Start offline practice or approved templates from the Play board or New Match; optional external replay import is under Advanced. Status refresh is read-only and no browser-supplied provider, endpoint, or credential is accepted.",
    historyJobsEyebrow: "Local match store",
    historyJobsTitle: "Saved matches",
    historyJobsHint:
      "Watch completed matches directly, download their spectator JSON, pause or resume where allowed, and view completed match scorecards. Start new matches from New Match.",
    historyJobsEmpty:
      "No saved matches yet. Start offline practice or an approved template from New Match.",
    historyAdvancedImportLabel: "Advanced: import external replay",
    historyAdvancedImportHint:
      "Optional: load a local ai-arena-viewer-export/1 JSON file. It uses the same viewer validation and unclaimed authenticity as Watch replay and is never uploaded.",
    watchReplay: "Watch replay",
    watchLoading: "Loading replay…",
    newMatchEyebrow: "Start a match",
    newMatchTitle: "New match",
    newMatchLede:
      "Choose offline practice or a server-approved template. Offline practice runs only the local script simulation; approved model templates can make billable server requests.",
    newMatchChoiceAria: "Choose match type",
    newMatchOfflineChoice: "Offline practice",
    newMatchApprovedChoice: "Approved template",
    newMatchApprovedEyebrow: "Server-approved only",
    newMatchApprovedTitle: "Approved server templates",
    newMatchApprovedHint:
      "Choose an operator-approved template. Model templates are never selected by default; review the budget and confirm with the current template version before starting. Only the template id and version confirmation are sent.",
    newMatchSelectPlaceholder: "Choose an approved template",
    newMatchStarted:
      "Match {id} started. Track progress, pause or resume, and watch the replay in History.",
  }),
  "zh-CN": Object.freeze({
    navNewMatch: "新对局",
    navHistory: "历史",
    navLeaderboard: "排行榜",
    practiceEyebrow: "立即开始",
    practiceTitle: "离线练习",
    practiceBody:
      "立即运行内置脚本坦克的确定性本地对局；不使用服务商、网络、账号或模型调用。",
    practiceStart: "开始离线练习",
    practiceSettings: "练习设置",
    practiceLocalNote:
      "仅运行内置本地脚本模拟并自动保存到本地历史；不调用模型提供商或网络。",
    historyPageEyebrow: "已保存对局",
    historyPageTitle: "历史",
    historyPageLede:
      "查看已保存对局、在允许时暂停或继续、直接观看已完成对局、下载导出或查看记分卡。请从对战棋盘或新对局页开始离线练习或已批准模板；可选的外部回放导入位于「高级」中。刷新状态只读取状态，浏览器不提交线路、端点或凭证。",
    historyJobsEyebrow: "本地对局存储",
    historyJobsTitle: "已保存对局",
    historyJobsHint:
      "直接观看已完成对局、下载观战 JSON、在允许时暂停或继续，并查看已完成对局记分卡。开始新对局请前往新对局页。",
    historyJobsEmpty: "还没有已保存对局。请在新对局页开始离线练习或已批准模板。",
    historyAdvancedImportLabel: "高级：导入外部回放",
    historyAdvancedImportHint:
      "可选：选择本地 ai-arena-viewer-export/1 JSON 导出文件。它与「观看回放」使用相同的观战校验且真实性未声明，文件不会上传。",
    watchReplay: "观看回放",
    watchLoading: "正在加载回放…",
    newMatchEyebrow: "开始对局",
    newMatchTitle: "新对局",
    newMatchLede:
      "选择离线练习或服务器批准的模板。离线练习仅运行本地脚本模拟；已批准的模型模板可能发起计费的服务端请求。",
    newMatchChoiceAria: "选择对局类型",
    newMatchOfflineChoice: "离线练习",
    newMatchApprovedChoice: "已批准模板",
    newMatchApprovedEyebrow: "仅限服务器批准",
    newMatchApprovedTitle: "已批准服务器模板",
    newMatchApprovedHint:
      "选择服务器批准模板。默认不会选中模型模板；开始前请查看预算并使用当前模板版本确认。请求只提交模板 ID 与版本确认。",
    newMatchSelectPlaceholder: "选择已批准模板",
    newMatchStarted:
      "对局 {id} 已开始。请在历史页查看进度、暂停或继续并观看回放。",
  }),
});

export function navigationText(language: Language): NavigationText {
  return NAVIGATION_MESSAGES[language] ?? NAVIGATION_MESSAGES.en;
}
