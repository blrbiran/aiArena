import type { Language } from "./i18n.ts";

export interface NavigationText {
  readonly navHome: string;
  readonly navHistory: string;
  readonly navLeaderboard: string;
  readonly landingEyebrow: string;
  readonly landingTitle: string;
  readonly landingLede: string;
  readonly practiceEyebrow: string;
  readonly practiceTitle: string;
  readonly practiceBody: string;
  readonly practiceStart: string;
  readonly practiceOpenBoard: string;
  readonly practiceSettings: string;
  readonly practiceLocalNote: string;
  readonly modelEyebrow: string;
  readonly modelTitle: string;
  readonly modelBody: string;
  readonly modelOpen: string;
  readonly historyEyebrow: string;
  readonly historyTitle: string;
  readonly historyBody: string;
  readonly historyOpen: string;
  readonly leaderboardEyebrow: string;
  readonly leaderboardTitle: string;
  readonly leaderboardBody: string;
  readonly leaderboardOpen: string;
  readonly historyPageEyebrow: string;
  readonly historyPageTitle: string;
  readonly historyPageLede: string;
}

export const NAVIGATION_MESSAGES: Readonly<
  Record<Language, NavigationText>
> = Object.freeze({
  en: Object.freeze({
    navHome: "Home",
    navHistory: "History",
    navLeaderboard: "Leaderboard",
    landingEyebrow: "Start here",
    landingTitle: "Choose how to play",
    landingLede:
      "Jump into offline practice, open server-approved model templates, review saved history, or inspect script-benchmark data.",
    practiceEyebrow: "Instant start",
    practiceTitle: "Offline practice",
    practiceBody:
      "Run a deterministic local match against the built-in script tanks right now. No provider, network, account, or model call is used.",
    practiceStart: "Start offline practice",
    practiceOpenBoard: "Open board",
    practiceSettings: "Practice settings",
    practiceLocalNote:
      "Runs only the built-in local script simulation; the Players & providers draft is not used here.",
    modelEyebrow: "Server-approved only",
    modelTitle: "Model match",
    modelBody:
      "Model matches use only the server-approved templates already configured on the local service. Existing start/confirmation and saved request budgets stay server-side; the browser never supplies providers, endpoints, models, or credentials.",
    modelOpen: "Open approved templates",
    historyEyebrow: "Saved locally",
    historyTitle: "History & replays",
    historyBody:
      "Pause or resume saved matches, replay or export completed matches, and import a local viewer JSON file.",
    historyOpen: "Open History",
    leaderboardEyebrow: "Script benchmark only",
    leaderboardTitle: "Leaderboard",
    leaderboardBody:
      "Review imported offline script-benchmark summaries with their original BatchResults intervals. Script data is never treated as a model ranking.",
    leaderboardOpen: "Open Leaderboard",
    historyPageEyebrow: "Local match store",
    historyPageTitle: "History",
    historyPageLede:
      "Start an approved server template, pause or resume saved matches, replay or export completed matches, and import local viewer JSON. Status refreshes are read-only; no browser-supplied provider, endpoint, or credential is accepted.",
  }),
  "zh-CN": Object.freeze({
    navHome: "首页",
    navHistory: "历史",
    navLeaderboard: "排行榜",
    landingEyebrow: "从这里开始",
    landingTitle: "选择游玩方式",
    landingLede:
      "立即开始离线练习、打开服务器批准的模型对局模板、查看已保存的历史对局，或查看脚本基准数据。",
    practiceEyebrow: "立即开始",
    practiceTitle: "离线练习",
    practiceBody:
      "立即运行内置脚本坦克的确定性本地对局；不使用服务商、网络、账号或模型调用。",
    practiceStart: "开始离线练习",
    practiceOpenBoard: "打开棋盘",
    practiceSettings: "练习设置",
    practiceLocalNote:
      "仅运行内置本地脚本模拟；此处不使用「玩家与服务商」草稿。",
    modelEyebrow: "仅限服务器批准",
    modelTitle: "模型对局",
    modelBody:
      "模型对局只使用本地服务已配置的服务器批准模板。现有开始/确认流程与已保存请求预算留在服务端；浏览器绝不提供线路、端点、模型或凭证。",
    modelOpen: "打开已批准模板",
    historyEyebrow: "本地保存",
    historyTitle: "历史与回放",
    historyBody:
      "暂停或继续已保存对局、回放或导出已完成对局，并在本地导入观战者 JSON 文件。",
    historyOpen: "打开历史",
    leaderboardEyebrow: "仅限脚本基准",
    leaderboardTitle: "排行榜",
    leaderboardBody:
      "查看导入的离线脚本基准摘要及其原始 BatchResults 区间。脚本数据绝不当作模型排名。",
    leaderboardOpen: "打开排行榜",
    historyPageEyebrow: "本地对局存储",
    historyPageTitle: "历史",
    historyPageLede:
      "从服务器批准模板开始，暂停或继续已保存对局，回放或导出已完成对局，并导入本地观战者 JSON。状态刷新只读；不接受浏览器提供的线路、端点或凭证。",
  }),
});

export function navigationText(language: Language): NavigationText {
  return NAVIGATION_MESSAGES[language] ?? NAVIGATION_MESSAGES.en;
}
