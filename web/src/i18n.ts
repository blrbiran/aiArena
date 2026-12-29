import { PRACTICE_LIMITS } from "../../src/practice-limits.ts";

export type Language = "en" | "zh-CN";

export const LANGUAGE_STORAGE_KEY = "ai-arena-ui-language";

const EN_MESSAGES = {
  documentTitle: "AI Arena — Tabletop Skirmish",
  brandSub: "Tabletop skirmish · offline",
  navLabel: "Pages",
  navPlay: "Play",
  navSettings: "Settings",
  playEyebrow: "Toy battlefield",
  boardTitleReplay: "Match replay",
  boardTitleReady: "Ready on the table",
  roundPillReplay: "Round {round} / {total}",
  roundPillIdle: "Round 0",
  start: "Start",
  replayControlsAria: "Replay controls",
  pause: "❚❚ Pause",
  play: "▶ Play",
  stepBack: "◀ Step",
  stepForward: "Step ▶",
  stepBackAria: "Step back one round",
  stepForwardAria: "Step forward one round",
  speed: "Speed",
  round: "Round",
  stageHint:
    "Press Start to run the real offline simulation, then replay each settled round on the board.",
  startLocalOnlyNote:
    "Start runs the built-in local script simulation, saves the completed match to local History automatically, and makes no provider or model call; the Players & providers draft is not used.",
  demoWatch: "Watch demo",
  demoWatchTitle:
    "Watch a read-only synthetic demo replay (no saved data, writes, or provider calls)",
  keyRoundJumpsAria: "Key round jumps",
  keyRoundJumpsLabel: "Key rounds",
  keyRoundJumpAria: "Jump to round {round}: {reason}",
  keyRoundVisible: "R{round} {reason}",
  keyRoundHit: "Hit",
  keyRoundBlocked: "Blocked",
  keyRoundElimination: "Elimination",
  keyRoundRing: "Ring",
  startError: "Could not start match: {message}",
  matchComplete: "Match complete · Ranking: {ranking}",
  boardAriaReplay:
    "Arena board at replay round {round} of {total}, {players} tanks",
  boardAriaReady: "Arena board ready to start, {players} tanks",
  rosterAria: "Tank status",
  teamVermilion: "Vermilion",
  teamTeal: "Teal",
  tankStateOut: "Out",
  tankStateReloading: "Reloading ({rounds})",
  tankStateReady: "Ready",
  statHp: "HP",
  statEnergy: "Energy",
  statAmmo: "Ammo",
  detailsAria: "Round details",
  detailsEyebrow: "Settled event ledger",
  detailsTitle: "Round details",
  detailsEmpty:
    "Start a match to inspect each actor's action, short public reason and settled result for every round.",
  detailsNote:
    "Reasons are public. Results and shots come from settled engine events, never recomputed hits.",
  noRounds: "No rounds were played for this match.",
  roundTitle: "Round {round}",
  roundMeta: "Actors: {actors} · Shots: {shots}",
  roundCaption: "Round {round} actions, public reasons and settled results",
  colActor: "Actor",
  colAction: "Action",
  colReason: "Public reason",
  colResult: "Result",
  settingsEyebrow: "Match configuration",
  settingsTitle: "Settings",
  settingsLede:
    "Changes apply to the next game only. Returning to the board keeps the current match, replay round and cursor exactly where they are.",
  backToBoard: "← Back to board",
  groupMatch: "Match",
  groupBoardRules: "Combat & board rules",
  groupTanksEnergy: "Tanks and energy",
  groupAmmoReload: "Ammo and reload",
  fieldSeed: "Seed",
  hintSeed: `Unsigned 32-bit integer (${PRACTICE_LIMITS.seedMin}–${PRACTICE_LIMITS.seedMax}); the same seed replays exactly.`,
  fieldPlayers: "Players",
  optionPlayers: "{count} tanks",
  fieldMaxRounds: "Max rounds",
  fieldBoardSize: "Board size",
  hintBoardSize: `One side of the square board (${PRACTICE_LIMITS.boardSizeMin}–${PRACTICE_LIMITS.boardSizeMax}).`,
  fieldObstacleDensity: "Obstacle density (%)",
  hintObstacleDensity:
    "0–100%, up to 0.01%; invalid values keep the prior setting.",
  fieldMinSpawnDistance: "Min spawn distance",
  hintMinSpawnDistance:
    "Integer {min}–{max} for the current board and player count. This is only a geometric upper bound; some obstacle/seed combinations may still have no valid layout.",
  fieldDamageRange: "Damage range",
  fieldDistanceFalloff: "Distance falloff",
  hintDistanceFalloff:
    "On: shots use the existing distance damage table. Off: each hit uses the flat damage value instead; range checks still use the aimed cell.",
  fieldFlatDamage: "Flat damage",
  hintFlatDamage:
    "Non-negative integer used when distance falloff is off (default 40). Disabled while falloff is on; the draft value is retained.",
  fieldDistinguishGrazes: "Distinguish grazes",
  hintDistinguishGrazes:
    "On: classify each hit on the first interceptor inside a closed square centered on its cell center with side half the cell (boundary inclusive). Touching only the outer edge or corner is a graze; geometry and stop cell are unchanged.",
  fieldGrazeDamageBps: "Graze damage (basis points)",
  hintGrazeDamageBps:
    "Integer basis points 0–10000 (default 5000 = 50%), applied after the base damage with half-up rounding (e.g. 25 → 13). Disabled while graze classification is off; the draft value is retained.",
  optionSwitchOn: "On",
  optionSwitchOff: "Off",
  fieldCollisionDamage: "Collision damage HP",
  fieldIllegalPenalty: "Illegal penalty HP",
  fieldIllegalFloor: "Illegal HP floor",
  fieldMaxHp: "Max HP",
  fieldStartingHp: "Starting HP",
  fieldMaxEnergy: "Max energy",
  fieldStartingEnergy: "Starting energy",
  fieldFireCost: "Fire cost",
  fieldWaitCharge: "Wait charge",
  fieldMaxAmmo: "Max ammo",
  fieldStartingAmmo: "Starting ammo",
  fieldReloadEvery: "Reload every (shots)",
  fieldReloadRounds: "Reload rounds",
  notAvailableEyebrow: "Honest boundaries",
  notAvailableTitle: "Not available in this slice",
  notAvailableNote:
    "These knobs are shown as unavailable instead of being faked.",
  notAvailableBadge: "Not available",
  naFogLabel: "Fog of war / hidden map cells",
  naFogReason:
    "Not available: the accepted observation exposes the full map in this slice.",
  naProviderLabel: "Use the player draft to start a model match",
  naProviderReason:
    "The player draft is for CLI export. To run models in the browser, choose an approved template in New Match.",
  naShieldLabel: "Enable shield and ultimate in Web settings",
  naShieldReason:
    "Off for standard games. The engine has opt-in ability rules, but abilities are not exposed as normal Web match controls.",
  naNetworkLabel: "Network multiplayer",
  naNetworkReason:
    "Matches run locally. Remote human multiplayer is not available.",
  fieldRing: "Electromagnetic ring",
  hintRing:
    "On for new matches: starts at round 5, shrinks every 3 rounds, first ring damage at round 8. Off keeps legacy no-ring rules and hash.",
  ringPanelAria: "Electromagnetic ring status",
  ringStatusLabel: "Electromagnetic ring",
  ringToggle: "Show ring overlay",
  ringStatusInactive:
    "Ring starts at round {startRound}; full board safe.",
  ringStatusFullBoard:
    "Ring active ({damage} damage per round); full board is safe — no cells take ring damage yet.",
  ringStatusShrunk:
    "Safe zone rows {minRow}–{maxRow}, cols {minCol}–{maxCol} (inclusive); outside takes {damage} HP at ring settlement.",
  ringDamageListTitle: "Ring damage recorded this round",
  ringDamageEvent:
    "{actorId} took {amount} ring damage ({hpBefore} → {hpAfter} HP)",
  resultRingDamageSuffix:
    "; ring damage -{amount} HP ({hpBefore} → {hpAfter})",
  causeRing: "ring",
  resultsAria: "Current-match final results",
  resultsEyebrow: "Current match",
  resultsTitle: "Final results",
  resultsStatusPending: "Not finished",
  resultsStatusComplete: "Final settlement",
  resultsNotStartedDetail:
    "Start a match to show the settled final ranking.",
  resultsInProgressDetail:
    "Replay round {round} of {total}; final results appear at the end.",
  resultsPendingDetail: "Waiting for the match to settle.",
  resultsEndElimination: "Settled by elimination",
  resultsEndRoundCap: "Settled at round cap",
  resultsRankLabel: "#{rank}",
  resultsSurvivor: "Survivor",
  resultsAliveAtCap: "Alive at round cap",
  resultsEliminatedRound: "Eliminated in round {round}",
  resultsEliminated: "Eliminated",
  resultsSourceNote:
    "From settled replay ranking and elimination records.",
  resultsTeamTitle: "Team ranking",
  resultsTeamNote: "Final team ranking from the imported replay.",
  viewerImportEyebrow: "Saved CLI match",
  viewerImportSavedMatchEyebrow: "Saved local match",
  viewerImportTitle: "Import saved CLI match",
  viewerImportHint:
    "Select a local viewer JSON export (ai-arena-viewer-export/1, max 4 MiB, up to 1000 rounds). It is read locally only.",
  viewerImportFileLabel: "Choose local JSON export",
  viewerImportNoNetworkNote:
    "Imported replays play from the local file only; no model call or network request runs.",
  viewerImportSavedMatchHint:
    "Viewing a completed match read from the local match store (ai-arena-viewer-export/1). Choosing a local JSON export below replaces this replay.",
  viewerImportSavedMatchNote:
    "Loaded from the completed local match export through the local service and checked by the same viewer import validation; no model call runs. Authenticity remains not claimed.",
  viewerImportImportedTitle: "Imported spectator replay",
  viewerImportSavedMatchTitle: "Saved-match replay",
  viewerImportDemoEyebrow: "Read-only demo",
  viewerImportDemoTitle: "Read-only demo replay",
  viewerImportDemoNote:
    "Deterministic synthetic script fixture validated by the same viewer import rules; no saved match, user data, writes, or provider call is used.",
  viewerImportDemoAuthenticity: "Demo source: synthetic (not a saved match)",
  viewerImportExitDemo: "Exit demo · return to Play",
  viewerImportAuthenticity: "Upload authenticity: not claimed",
  viewerImportSavedMatchAuthenticity: "Source authenticity: not claimed",
  viewerImportDriverUnknown: "Driver: unknown (not verified)",
  viewerImportDriverScriptDeclared: "Driver: script (declared, not proof)",
  viewerImportDriverModelDeclared: "Driver: model (declared, not proof)",
  viewerImportSource:
    "Source {schema} · seed {seed} · {players} players · {rounds} rounds",
  viewerImportExit: "Exit imported replay · return to local Script Start",
  viewerImportExitSavedMatch: "Exit replay · return to History",
  viewerImportErrorTitle:
    "Import rejected; the active match is unchanged.",
  viewerImportTooLarge: "The selected file is too large (limit 4 MiB).",
  viewerImportInvalidJson: "The selected file is not valid JSON.",
  viewerImportInvalidSchema:
    "Unsupported viewer export format; expected ai-arena-viewer-export/1 spectator JSON.",
  viewerImportTooManyRounds:
    "The replay exceeds the 1000-round import limit.",
  viewerImportInvalidMetadata:
    "The viewer export metadata is invalid or inconsistent.",
  viewerImportInvalidState: "The exported match state is invalid.",
  viewerImportInvalidRounds: "The exported round data is invalid.",
  viewerImportInvalidDecision: "The exported decision data is invalid.",
  viewerImportInvalidEvent: "The exported event data is invalid.",
  viewerImportInvalidRanking: "The exported ranking data is invalid.",
  viewerImportFileReadFailed: "The selected file could not be read locally.",
  resumableEyebrow: "Local resumable matches",
  resumableTitle: "Resumable matches",
  resumableHint:
    "Lists matches from the same local store used by the CLI. Refresh status only reads status: it never runs a match or makes model requests. Start or Resume may make model requests from the local server if the saved or configured match uses a model, which can incur server-side provider charges; saved request budgets are retained and enforced. The browser needs no credentials and never sends credentials or secrets. The separate offline Web Start demo and imported replays stay local and make no model calls.",
  resumableRefresh: "Refresh status",
  resumableLoading: "Loading matches…",
  resumableEmpty: "No resumable matches in the local store yet.",
  resumableTemplatesLabel: "Approved server template",
  resumableNoTemplates:
    "No server-approved match template is configured. CLI-created matches can still be resumed.",
  resumableStart: "Start approved match",
  resumableId: "Match ID",
  resumablePhase: "State",
  resumableRecoveryNote:
    "Default jobs make one attempt per seat. Recovery-enabled jobs (max attempts {maxAttempts}) may retry once only after an explicit HTTP 429 or 503; each attempt counts toward the same saved request budget, and interrupted or unknown sends are never replayed automatically.",
  resumableRecoveryAttempts: "Recovery attempts recorded: {count}",
  resumableRounds: "Settled rounds: {settled} / {total}",
  resumableRequestsReserved: "Reserved requests: {count}",
  resumableInterruptedResponses: "Interrupted responses: {count}",
  resumablePause: "Pause",
  resumableResume: "Resume",
  resumableExport: "Export spectator JSON",
  resumableBusy: "Working…",
  resumablePhaseInProgress: "In progress",
  resumablePhasePaused: "Paused",
  resumablePhaseResumable: "Resumable",
  resumablePhaseCompleted: "Completed",
  resumablePhaseError: "Error",
  resumableCreatedLabel: "Created",
  resumableCreatedUnknown: "Unknown",
  resumableReadOnly: "Read-only",
  resumableSourceOfflinePractice: "Offline practice",
  resumableSourceScript: "Script match",
  resumableSourceModel: "Model match",
  resumableSourceUnknown: "Saved match",
  resumableErrorNetwork: "Could not reach the local match service.",
  resumableErrorInvalidResponse: "The local match service returned invalid data.",
  resumableErrorForbidden: "The local request was rejected by security checks.",
  resumableErrorNotFound: "That match was not found.",
  resumableErrorConflict: "That action is not allowed in the current match state.",
  resumableErrorProtocolUnsupported:
    "This match is read-only because its saved protocol cannot be resumed on this runtime.",
  resumableResumeBlocked: "Resume unavailable",
  resumableResumeBlockedReason:
    "This match is read-only and cannot be resumed on this runtime.",
  resumableResumeBlockedLegacyModel:
    "Read-only: this legacy match has no saved protocol version and cannot be resumed without guessing the old prompt.",
  resumableResumeBlockedPinnedProtocol:
    "Read-only: this match is pinned to a protocol version that this runtime does not support.",
  resumableErrorBusy: "Too many running matches or requests; try again shortly.",
  resumableErrorUnavailable: "The local match store service is unavailable.",
  resumableErrorInvalidRequest: "The match request is invalid.",
  resumableErrorServer: "The local match service failed.",
  resumableErrorPrecondition:
    "The approved template changed or requires confirmation; refresh before starting.",
  resumableBudgetTitle: "Pre-start budget summary",
  resumableBudgetKind: "Template kind: {kind}",
  resumableBudgetKindScript: "Script (offline fake)",
  resumableBudgetKindModel: "Model (server-configured)",
  resumableBudgetTotalRequests:
    "Total request cap (includes retries): {count}",
  resumableBudgetRounds: "Round limit: {rounds}",
  resumableBudgetDeadline: "Per-round time limit: {ms} ms",
  resumableBudgetMaxAttempts: "Max attempts per seat: {attempts}",
  resumableBudgetUnavailable:
    "Budget unavailable: this server-approved template configuration is invalid.",
  resumableReviewStart: "Review budget and start",
  resumableConfirmTitle: "Confirm match start",
  resumableConfirmBudgetNote:
    "Confirm this approved template and its budget. Only one start request is sent.",
  resumableConfirmStart: "Confirm start",
  resumableCancel: "Cancel",
  resumableScorecardTitle: "Match scorecard",
  resumableScorecardView: "View scorecard",
  resumableScorecardHide: "Hide scorecard",
  resumableScorecardLoading: "Loading scorecard…",
  resumableScorecardError: "Could not load the scorecard for this match.",
  resumableScorecardUnavailable:
    "The scorecard is not available for this unfinished or invalid match.",
  resumableScorecardNote:
    "The scorecard is derived from the local completed match log with replay verification. It does not verify the origin or authenticity of an imported viewer file.",
  resumableScorecardOfficialRanking: "Official ranking: {ranking}",
  resumableScorecardTeamRanking: "Official team ranking: {ranking}",
  resumableScorecardScored: "Scored",
  resumableScorecardUnscored: "Unscored",
  resumableScorecardUnscoredReasons: "Unscored reasons:",
  resumableScorecardPairwiseScore: "Pairwise evaluation score: {score}",
  resumableScorecardPairwise:
    "Pairwise W/T/L: {wins}/{ties}/{losses} (opponents: {opponents})",
  resumableScorecardDecisionCoverage: "Decision coverage: {value}",
  resumableScorecardActionCoverage: "Action coverage: {value}",
  resumableScorecardMissingDecisions:
    "Missing decisions: {missing}; unexpected records: {unexpected}",
  resumableScorecardAbstainReasons: "Abstain reasons: {reasons}",
  resumableScorecardShots: "Shots: {value}",
  resumableScorecardHits: "Hits: {value}",
  resumableScorecardDirect: "Direct hits: {value}",
  resumableScorecardGraze: "Graze hits: {value}",
  resumableScorecardDamage: "Actual damage: {value}",
  resumableScorecardBlocked: "Blocked: {value}",
  resumableScorecardReloadCompliance: "Reloading compliance: {value}",
  resumableScorecardReloadOpportunities: "Reloading opportunities: {value}",
  resumableScorecardLeadHit: "Observable lead hit: {value}",
  resumableScorecardUntested: "untested",
  resumableScorecardNoOpportunities: "no opportunities",
  resumableScorecardPlayer: "Player",
  resumableScorecardTeam: "Team",
  resumableScorecardMembers: "Members: {members}",
  resumableScorecardReasonNoDecisionOpportunities:
    "No decision opportunities recorded",
  resumableScorecardReasonIncompleteDecisionData:
    "Incomplete decision data; attribution is unknown",
  resumableScorecardReasonAllAbstained:
    "All decision opportunities abstained",
  resumableScorecardReasonUnresolvedFailure:
    "Explicit unresolved failure decision present",
  resumableScorecardReasonZeroValidMoves: "Zero valid moves recorded",
  resumableScorecardReasonNoOpponents: "Fewer than two participants",
  postMoveShotsCue:
    "Post-move shot timing (rules {version}): shots are settled against positions after movement, not round-start positions.",
  terrainCoverLabel: "Indestructible cover",
  terrainCoverNote:
    "All obstacle tiles — timber crates, rocks, and steel barricades — are indestructible cover and block movement, shots, and sight.",
  rendererNote: "Q-style canvas renderer",
  deterministicNote:
    "Deterministic local simulate · no provider or network calls",
  languageSwitchLabel: "简体中文",
  languageSwitchAria: "Switch to Simplified Chinese",
  languageGroupAria: "Interface language",
  languageEnglishAria: "English",
  languageChineseAria: "Simplified Chinese",
  actionMove: "Move to ({row}, {col})",
  actionFire: "Fire at ({row}, {col})",
  actionShield: "Shield",
  actionUltimate: "Ultimate at ({row}, {col})",
  actionReload: "Reload",
  actionWait: "Wait",
  actionAbstain: "Abstained",
  resultIllegal: "Illegal action ({reason}): -{penalty} HP",
  resultAbstain: "Abstained",
  resultSettled: "Settled",
  resultCollision: "Collision at {coord}",
  resultMoved: "Moved to {coord}",
  resultMoveFallback: "Move to {coord}",
  resultHit: "Hit {targetId}",
  resultHitWithDamage: "Hit {targetId} for {amount} HP",
  resultDirectHit: "Direct hit {targetId}",
  resultDirectHitWithDamage: "Direct hit {targetId} for {amount} HP",
  resultGrazeHit: "Graze hit {targetId}",
  resultGrazeHitWithDamage: "Graze hit {targetId} for {amount} HP",
  resultBlocked: "Blocked at {coord}",
  resultMiss: "Missed",
  resultShotSettled: "Shot settled: {outcome}",
  resultFireFallback: "Fire at {coord}",
  resultReloaded: "Reloaded",
  resultReloading: "Reloading ({remaining} round(s) left)",
  resultReloadFallback: "Reload",
  resultWaited: "Waited (+{charge} energy)",
  resultWaitFallback: "Waited",
  resultShieldRecorded: "Shield recorded (no engine effect in this slice)",
  resultUltimateRecorded:
    "Ultimate at {coord} recorded (no engine effect in this slice)",
  resultEliminatedSuffix: "; eliminated ({cause})",
  unknownCell: "unknown cell",
  causeShot: "shot",
  causeCollision: "collision",
  causePenalty: "penalty",
  validationSeed: "Seed must be an unsigned 32-bit integer.",
  validationPlayerCount:
    "Player count must be an integer between 2 and 4.",
  validationHpStarting: "Starting HP must be between 1 and Max HP.",
  validationHpMax: "Max HP must be at least 1.",
  validationEnergyStarting:
    "Starting energy must be between 0 and Max energy.",
  validationEnergyMax: "Max energy must be a non-negative integer.",
  validationFireCost: "Fire cost must be a non-negative integer.",
  validationWaitCharge: "Wait charge must be a non-negative integer.",
  validationAmmoStarting: "Starting ammo must be between 0 and Max ammo.",
  validationAmmoMax: "Max ammo must be a non-negative integer.",
  validationReloadEvery: "Reload every must be at least 1.",
  validationReloadRounds: "Reload rounds must be at least 1.",
  validationObstacleDensity:
    "Obstacle density must be between 0 and 100%, in 0.01% steps.",
  validationBoardSize: `Board size must be an integer between ${PRACTICE_LIMITS.boardSizeMin} and ${PRACTICE_LIMITS.boardSizeMax}.`,
  validationMinSpawnDistance:
    "Min spawn distance must be a non-negative integer within the geometric bound for the current board and player count.",
  validationMaxRounds: `Max rounds must be an integer between ${PRACTICE_LIMITS.maxRoundsMin} and ${PRACTICE_LIMITS.maxRoundsMax}.`,
  validationLayoutAttempts: `Map layout attempts must be between ${PRACTICE_LIMITS.maxLayoutAttemptsMin} and ${PRACTICE_LIMITS.maxLayoutAttemptsMax}.`,
  practiceLayoutUnavailable:
    "No valid spawn layout was found for these settings and seed. Try another seed, fewer obstacles or players, or a smaller minimum spawn distance.",
  validationDamageRange: "Damage range must be between 1 and 6.",
  validationCollisionDamage:
    "Collision damage must be a non-negative integer.",
  validationIllegalPenalty:
    "Illegal penalty must be a non-negative integer.",
  validationIllegalMinHp: "Illegal HP floor must be a non-negative integer.",
  validationGeneric: "Invalid settings. Check the values and try again.",
} as const;

export type MessageKey = keyof typeof EN_MESSAGES;

const ZH_CN_MESSAGES: Record<MessageKey, string> = {
  documentTitle: "AI Arena — 桌面坦克对战",
  brandSub: "桌面坦克对战 · 离线",
  navLabel: "页面",
  navPlay: "对战",
  navSettings: "设置",
  playEyebrow: "玩具战场",
  boardTitleReplay: "对局回放",
  boardTitleReady: "桌面待命",
  roundPillReplay: "第 {round} / {total} 回合",
  roundPillIdle: "第 0 回合",
  start: "开始",
  replayControlsAria: "回放控制",
  pause: "❚❚ 暂停",
  play: "▶ 播放",
  stepBack: "◀ 上一步",
  stepForward: "下一步 ▶",
  stepBackAria: "后退一回合",
  stepForwardAria: "前进一回合",
  speed: "速度",
  round: "回合",
  stageHint: "点击开始运行真实的离线模拟，然后可在棋盘上逐回合回放已结算的结果。",
  startLocalOnlyNote:
    "「开始」只运行内置的本地脚本模拟，并自动将已完成对局保存到本地历史；不会使用「玩家与提供商」草稿，也不会调用任何模型提供商。",
  demoWatch: "观看演示",
  demoWatchTitle:
    "观看只读合成演示回放（不使用历史数据、不写入，也不调用服务商）",
  keyRoundJumpsAria: "关键回合跳转",
  keyRoundJumpsLabel: "关键回合",
  keyRoundJumpAria: "跳转到第 {round} 回合：{reason}",
  keyRoundVisible: "第{round}回合 {reason}",
  keyRoundHit: "命中",
  keyRoundBlocked: "阻挡",
  keyRoundElimination: "淘汰",
  keyRoundRing: "电磁圈",
  startError: "无法开始对局：{message}",
  matchComplete: "对局结束 · 排名：{ranking}",
  boardAriaReplay: "竞技场棋盘：回放第 {round}/{total} 回合，{players} 辆坦克",
  boardAriaReady: "竞技场棋盘：准备开始，{players} 辆坦克",
  rosterAria: "坦克状态",
  teamVermilion: "朱红队",
  teamTeal: "青绿队",
  tankStateOut: "出局",
  tankStateReloading: "装填中（{rounds}）",
  tankStateReady: "就绪",
  statHp: "生命",
  statEnergy: "能量",
  statAmmo: "弹药",
  detailsAria: "回合详情",
  detailsEyebrow: "已结算事件记录",
  detailsTitle: "回合详情",
  detailsEmpty: "开始对局后，可查看每个回合每位行动者的行动、简短公开理由与结算结果。",
  detailsNote: "理由为公开信息。结果与射击来自已结算的引擎事件，不重新计算命中。",
  noRounds: "本场对局没有进行任何回合。",
  roundTitle: "第 {round} 回合",
  roundMeta: "行动者：{actors} · 射击：{shots}",
  roundCaption: "第 {round} 回合的行动、公开理由与结算结果",
  colActor: "行动者",
  colAction: "行动",
  colReason: "公开理由",
  colResult: "结果",
  settingsEyebrow: "对局配置",
  settingsTitle: "设置",
  settingsLede: "修改仅应用于下一场对局。返回棋盘时，当前对局、回放回合与游标位置都会保持不变。",
  backToBoard: "← 返回棋盘",
  groupMatch: "对局",
  groupBoardRules: "战斗与棋盘规则",
  groupTanksEnergy: "坦克与能量",
  groupAmmoReload: "弹药与装填",
  fieldSeed: "种子",
  hintSeed: `无符号 32 位整数（${PRACTICE_LIMITS.seedMin}–${PRACTICE_LIMITS.seedMax}）；相同种子会精确重放。`,
  fieldPlayers: "玩家",
  optionPlayers: "{count} 辆坦克",
  fieldMaxRounds: "最大回合数",
  fieldBoardSize: "棋盘尺寸",
  hintBoardSize: `正方形棋盘的单边长度（${PRACTICE_LIMITS.boardSizeMin}–${PRACTICE_LIMITS.boardSizeMax}）。`,
  fieldObstacleDensity: "障碍密度（%）",
  hintObstacleDensity: "0–100%，精确到 0.01%；无效值会保留原设置。",
  fieldMinSpawnDistance: "最小出生距离",
  hintMinSpawnDistance:
    "当前棋盘与玩家数量下为 {min}–{max} 的整数。这只是几何上限；某些障碍/种子组合仍可能没有可用布局。",
  fieldDamageRange: "伤害射程",
  fieldDistanceFalloff: "距离衰减",
  hintDistanceFalloff:
    "开：沿用现有按距离查表伤害。关：所有命中改用固定伤害，射程检查仍针对瞄准格。",
  fieldFlatDamage: "固定伤害",
  hintFlatDamage:
    "距离衰减关闭时使用的非负整数固定伤害（默认 40）。衰减开启时禁用此输入，但保留草稿值。",
  fieldDistinguishGrazes: "区分擦边",
  hintDistinguishGrazes:
    "开：对首个拦截坦克按以其格中心为中心、边长半格的闭合正方形判定正中或擦边（边界计入正中）；只触及外围边界或角为擦边，射线、拦截点与耗弹不变。",
  fieldGrazeDamageBps: "擦边伤害（基点）",
  hintGrazeDamageBps:
    "整数基点 0–10000（默认 5000 = 50%），在基础伤害之后按 half-up 取整（例如 25 → 13）。擦边区分关闭时禁用此输入，但保留草稿值。",
  optionSwitchOn: "开",
  optionSwitchOff: "关",
  fieldCollisionDamage: "碰撞伤害生命",
  fieldIllegalPenalty: "非法行动惩罚生命",
  fieldIllegalFloor: "非法行动生命下限",
  fieldMaxHp: "最大生命值",
  fieldStartingHp: "初始生命值",
  fieldMaxEnergy: "最大能量",
  fieldStartingEnergy: "初始能量",
  fieldFireCost: "射击消耗",
  fieldWaitCharge: "等待充能",
  fieldMaxAmmo: "最大弹药",
  fieldStartingAmmo: "初始弹药",
  fieldReloadEvery: "每几次射击后装填",
  fieldReloadRounds: "装填回合数",
  notAvailableEyebrow: "功能边界",
  notAvailableTitle: "当前切片暂不可用",
  notAvailableNote: "这些选项会明确标记为暂不可用，而不是伪造效果。",
  notAvailableBadge: "暂不可用",
  naFogLabel: "战争迷雾 / 隐藏地图格",
  naFogReason: "暂不可用：当前切片中已接受的观测会暴露完整地图。",
  naProviderLabel: "用玩家草稿直接启动模型局",
  naProviderReason: "玩家草稿用于导出 CLI 配置；在网页开模型局，请到「新对局」选择已批准的模板。",
  naShieldLabel: "在网页设置启用护盾和终极技能",
  naShieldReason: "标准对局默认关闭。引擎已有可选技能规则，网页尚未开放为常规开局选项。",
  naNetworkLabel: "联机多人",
  naNetworkReason: "对局在本机运行，不支持真人远程联机。",
  fieldRing: "电磁圈",
  hintRing:
    "新对局默认开启：第 5 回合开始，每 3 回合缩一圈，第 8 回合首次圈伤。关闭后沿用无圈旧规则与哈希。",
  ringPanelAria: "电磁圈状态",
  ringStatusLabel: "电磁圈",
  ringToggle: "显示电磁圈覆盖层",
  ringStatusInactive:
    "电磁圈将于第 {startRound} 回合开始；当前全图安全。",
  ringStatusFullBoard:
    "电磁圈已激活（每回合 {damage} 点伤害）；当前全图安全，尚无会受到圈伤的格子。",
  ringStatusShrunk:
    "安全区：行 {minRow}–{maxRow}，列 {minCol}–{maxCol}（含边界）；圈外伤在圈结算时扣除 {damage} 点生命。",
  ringDamageListTitle: "本回合已记录的圈伤",
  ringDamageEvent:
    "{actorId} 受到 {amount} 点电磁圈伤害（生命 {hpBefore} → {hpAfter}）",
  resultRingDamageSuffix:
    "；电磁圈伤害 -{amount} 点（生命 {hpBefore} → {hpAfter}）",
  causeRing: "电磁圈",
  resultsAria: "本局最终名次",
  resultsEyebrow: "当前对局",
  resultsTitle: "本局名次",
  resultsStatusPending: "尚未结束",
  resultsStatusComplete: "最终结算",
  resultsNotStartedDetail: "开始对局后，将在结算完成时显示本局名次。",
  resultsInProgressDetail:
    "当前回放第 {round}/{total} 回合；对局结束后显示最终名次。",
  resultsPendingDetail: "等待对局结算。",
  resultsEndElimination: "已按淘汰结算",
  resultsEndRoundCap: "已按最大回合数结算",
  resultsRankLabel: "第{rank}名",
  resultsSurvivor: "存活",
  resultsAliveAtCap: "轮数封顶仍存活",
  resultsEliminatedRound: "第 {round} 回合淘汰",
  resultsEliminated: "已淘汰",
  resultsSourceNote: "来自已结算回放的最终排名与淘汰记录。",
  resultsTeamTitle: "队伍排名",
  resultsTeamNote: "来自导入回放的最终队伍排名。",
  viewerImportEyebrow: "已保存的 CLI 对局",
  viewerImportSavedMatchEyebrow: "本地已保存对局",
  viewerImportTitle: "导入已保存的 CLI 对局",
  viewerImportHint:
    "选择本地观战 JSON 导出文件（ai-arena-viewer-export/1，上限 4 MiB、1000 回合），仅在本地读取。",
  viewerImportFileLabel: "选择本地 JSON 导出文件",
  viewerImportNoNetworkNote:
    "导入回放仅从本地文件播放；不会调用模型或发起网络请求。",
  viewerImportSavedMatchHint:
    "正在查看从本机对局存储读取的已完成对局（ai-arena-viewer-export/1）。下方选择本地 JSON 导出会替换此回放。",
  viewerImportSavedMatchNote:
    "回放来自本机服务提供的已完成对局导出，并通过相同的观战导入校验；不会调用模型。真实性仍未声明。",
  viewerImportImportedTitle: "导入的观战回放",
  viewerImportSavedMatchTitle: "已保存对局回放",
  viewerImportDemoEyebrow: "只读演示",
  viewerImportDemoTitle: "只读演示回放",
  viewerImportDemoNote:
    "确定性合成脚本固定夹具，经相同观战导入校验；不使用历史对局、用户数据、写入或服务商调用。",
  viewerImportDemoAuthenticity: "演示来源：合成（非历史对局）",
  viewerImportExitDemo: "退出演示 · 返回对战",
  viewerImportAuthenticity: "上传真实性：未声明",
  viewerImportSavedMatchAuthenticity: "来源真实性：未声明",
  viewerImportDriverUnknown: "驱动：未知（未验证）",
  viewerImportDriverScriptDeclared: "驱动：脚本（已声明，非证明）",
  viewerImportDriverModelDeclared: "驱动：模型（已声明，非证明）",
  viewerImportSource:
    "来源 {schema} · 种子 {seed} · {players} 名玩家 · {rounds} 回合",
  viewerImportExit: "退出导入回放 · 返回本地脚本开始",
  viewerImportExitSavedMatch: "退出回放 · 返回历史",
  viewerImportErrorTitle: "导入被拒绝；当前对局保持不变。",
  viewerImportTooLarge: "所选文件过大（上限 4 MiB）。",
  viewerImportInvalidJson: "所选文件不是有效的 JSON。",
  viewerImportInvalidSchema:
    "不支持的观战导出格式；需要 ai-arena-viewer-export/1 观战 JSON。",
  viewerImportTooManyRounds: "回放超过 1000 回合的导入上限。",
  viewerImportInvalidMetadata: "观战导出元数据无效或不一致。",
  viewerImportInvalidState: "导出的对局状态无效。",
  viewerImportInvalidRounds: "导出的回合数据无效。",
  viewerImportInvalidDecision: "导出的行动与理由数据无效。",
  viewerImportInvalidEvent: "导出的事件数据无效。",
  viewerImportInvalidRanking: "导出的排名数据无效。",
  viewerImportFileReadFailed: "无法在本地读取所选文件。",
  resumableEyebrow: "本机可续跑对局",
  resumableTitle: "可续跑对局",
  resumableHint:
    "列出与 CLI 共用同一本地存储的对局。刷新状态只读取状态，不会运行对局，也不会发起模型请求。开始或继续时，如果保存或配置的对局使用模型，本机服务端可能会发起模型请求，从而产生服务端模型费用；已保存的请求预算会保留并强制执行。浏览器无需凭证，也绝不会发送凭证或密钥。独立的离线 Web 开始演示与导入回放仍仅在本地运行，不会调用模型。",
  resumableRefresh: "刷新状态",
  resumableLoading: "正在读取对局…",
  resumableEmpty: "本地存储中还没有可续跑对局。",
  resumableTemplatesLabel: "服务端批准模板",
  resumableNoTemplates: "未配置服务端批准的模板；仍可继续 CLI 创建的对局。",
  resumableStart: "开始模板对局",
  resumableId: "对局 ID",
  resumablePhase: "状态",
  resumableRecoveryNote:
    "默认对局每席只尝试一次。启用恢复的对局（每席最多 {maxAttempts} 次尝试）仅会在明确的 HTTP 429 或 503 后最多重试一次；每次尝试都计入同一份已保存的请求预算，中断或状态未知的请求不会在重启后自动重放。",
  resumableRecoveryAttempts: "已记录恢复尝试次数：{count}",
  resumableRounds: "已结算轮数：{settled} / {total}",
  resumableRequestsReserved: "已预留请求数：{count}",
  resumableInterruptedResponses: "中断回复数：{count}",
  resumablePause: "暂停",
  resumableResume: "继续",
  resumableExport: "导出观战 JSON",
  resumableBusy: "处理中…",
  resumablePhaseInProgress: "进行中",
  resumablePhasePaused: "已暂停",
  resumablePhaseResumable: "可继续",
  resumablePhaseCompleted: "已完成",
  resumablePhaseError: "错误",
  resumableCreatedLabel: "创建于",
  resumableCreatedUnknown: "未知",
  resumableReadOnly: "只读",
  resumableSourceOfflinePractice: "离线练习",
  resumableSourceScript: "脚本对局",
  resumableSourceModel: "模型对局",
  resumableSourceUnknown: "已保存对局",
  resumableErrorNetwork: "无法连接本机对局服务。",
  resumableErrorInvalidResponse: "本机对局服务返回了无效数据。",
  resumableErrorForbidden: "本机请求未通过安全校验。",
  resumableErrorNotFound: "找不到该对局。",
  resumableErrorConflict: "当前对局状态不允许此操作。",
  resumableErrorProtocolUnsupported:
    "该对局为只读，因为当前程序无法继续其保存的协议。",
  resumableResumeBlocked: "无法继续",
  resumableResumeBlockedReason:
    "该对局为只读，无法在当前程序上继续。",
  resumableResumeBlockedLegacyModel:
    "只读：该旧对局没有保存协议版本，无法在不猜测旧提示词的情况下继续。",
  resumableResumeBlockedPinnedProtocol:
    "只读：该对局锁定的协议版本不受当前程序支持，无法继续。",
  resumableErrorBusy: "正在运行的对局或请求过多，请稍后重试。",
  resumableErrorUnavailable: "对局本地存储服务不可用。",
  resumableErrorInvalidRequest: "对局请求无效。",
  resumableErrorServer: "本机对局服务出错。",
  resumableErrorPrecondition:
    "批准模板已变化或需要确认，请刷新后再开始。",
  resumableBudgetTitle: "启动前预算摘要",
  resumableBudgetKind: "模板类型：{kind}",
  resumableBudgetKindScript: "脚本（离线模拟）",
  resumableBudgetKindModel: "模型（服务端配置）",
  resumableBudgetTotalRequests: "总请求上限（含重试）：{count}",
  resumableBudgetRounds: "回合上限：{rounds}",
  resumableBudgetDeadline: "每轮时限：{ms} 毫秒",
  resumableBudgetMaxAttempts: "每席最大尝试次数：{attempts}",
  resumableBudgetUnavailable: "预算不可用：该服务端批准模板配置无效。",
  resumableReviewStart: "查看预算并确认开始",
  resumableConfirmTitle: "确认开始对局",
  resumableConfirmBudgetNote:
    "确认使用该批准模板及其预算；只会发送一次启动请求。",
  resumableConfirmStart: "确认开始",
  resumableCancel: "取消",
  resumableScorecardTitle: "对局记分卡",
  resumableScorecardView: "查看记分卡",
  resumableScorecardHide: "收起记分卡",
  resumableScorecardLoading: "正在读取记分卡…",
  resumableScorecardError: "无法读取该对局的记分卡。",
  resumableScorecardUnavailable: "该未完成或无效对局暂无记分卡。",
  resumableScorecardNote:
    "记分卡来自本地已完成对局日志及回放校验，不验证导入观战文件的来源或真实性。",
  resumableScorecardOfficialRanking: "官方名次：{ranking}",
  resumableScorecardTeamRanking: "官方队伍名次：{ranking}",
  resumableScorecardScored: "已计分",
  resumableScorecardUnscored: "未计分",
  resumableScorecardUnscoredReasons: "未计分原因：",
  resumableScorecardPairwiseScore: "两两评测积分：{score}",
  resumableScorecardPairwise:
    "两两胜/平/负：{wins}/{ties}/{losses}（对手：{opponents}）",
  resumableScorecardDecisionCoverage: "决策覆盖率：{value}",
  resumableScorecardActionCoverage: "行动覆盖率：{value}",
  resumableScorecardMissingDecisions:
    "缺失决策：{missing}；额外记录：{unexpected}",
  resumableScorecardAbstainReasons: "弃权原因：{reasons}",
  resumableScorecardShots: "射击：{value}",
  resumableScorecardHits: "命中：{value}",
  resumableScorecardDirect: "正中命中：{value}",
  resumableScorecardGraze: "擦边命中：{value}",
  resumableScorecardDamage: "实际伤害：{value}",
  resumableScorecardBlocked: "被阻挡：{value}",
  resumableScorecardReloadCompliance: "装填合规：{value}",
  resumableScorecardReloadOpportunities: "装填机会：{value}",
  resumableScorecardLeadHit: "可观察预判命中：{value}",
  resumableScorecardUntested: "未测试",
  resumableScorecardNoOpportunities: "无机会",
  resumableScorecardPlayer: "玩家",
  resumableScorecardTeam: "队伍",
  resumableScorecardMembers: "成员：{members}",
  resumableScorecardReasonNoDecisionOpportunities: "未记录到决策机会",
  resumableScorecardReasonIncompleteDecisionData: "决策数据不完整，无法归因",
  resumableScorecardReasonAllAbstained: "所有决策机会均为弃权",
  resumableScorecardReasonUnresolvedFailure: "存在明确的未解决失败决策",
  resumableScorecardReasonZeroValidMoves: "未记录到有效行动",
  resumableScorecardReasonNoOpponents: "参与者少于两名",
  postMoveShotsCue:
    "移动后炮火结算（规则 {version}）：炮弹按移动后的站位判定，而非轮初站位。",
  terrainCoverLabel: "不可破坏掩体",
  terrainCoverNote:
    "所有障碍格（木箱、岩石、钢制路障）均为不可破坏掩体，会阻挡移动、射击与视线。",
  rendererNote: "Q 版画布渲染器",
  deterministicNote: "本地确定性模拟 · 不调用模型服务或网络",
  languageSwitchLabel: "English",
  languageSwitchAria: "切换为英文",
  languageGroupAria: "界面语言",
  languageEnglishAria: "英文",
  languageChineseAria: "简体中文",
  actionMove: "移动到 ({row}, {col})",
  actionFire: "射击 ({row}, {col})",
  actionShield: "护盾",
  actionUltimate: "终极技能 ({row}, {col})",
  actionReload: "装填",
  actionWait: "等待",
  actionAbstain: "弃权",
  resultIllegal: "非法行动（{reason}）：-{penalty} 生命",
  resultAbstain: "弃权",
  resultSettled: "已结算",
  resultCollision: "在 {coord} 发生碰撞",
  resultMoved: "移动到 {coord}",
  resultMoveFallback: "移动到 {coord}",
  resultHit: "命中 {targetId}",
  resultHitWithDamage: "命中 {targetId}，造成 {amount} 点伤害",
  resultDirectHit: "正中命中 {targetId}",
  resultDirectHitWithDamage: "正中命中 {targetId}，造成 {amount} 点伤害",
  resultGrazeHit: "擦边命中 {targetId}",
  resultGrazeHitWithDamage: "擦边命中 {targetId}，造成 {amount} 点伤害",
  resultBlocked: "在 {coord} 被阻挡",
  resultMiss: "未命中",
  resultShotSettled: "射击已结算：{outcome}",
  resultFireFallback: "射击 {coord}",
  resultReloaded: "装填完成",
  resultReloading: "装填中（剩余 {remaining} 回合）",
  resultReloadFallback: "装填",
  resultWaited: "等待（+{charge} 能量）",
  resultWaitFallback: "等待",
  resultShieldRecorded: "已记录护盾（当前切片无引擎效果）",
  resultUltimateRecorded: "已记录终极技能 {coord}（当前切片无引擎效果）",
  resultEliminatedSuffix: "；已淘汰（{cause}）",
  unknownCell: "未知格",
  causeShot: "射击",
  causeCollision: "碰撞",
  causePenalty: "惩罚",
  validationSeed: "种子必须是无符号 32 位整数。",
  validationPlayerCount: "玩家人数必须是 2 到 4 之间的整数。",
  validationHpStarting: "初始生命值必须在 1 到最大生命值之间。",
  validationHpMax: "最大生命值至少为 1。",
  validationEnergyStarting: "初始能量必须在 0 到最大能量之间。",
  validationEnergyMax: "最大能量必须是非负整数。",
  validationFireCost: "射击消耗必须是非负整数。",
  validationWaitCharge: "等待充能必须是非负整数。",
  validationAmmoStarting: "初始弹药必须在 0 到最大弹药之间。",
  validationAmmoMax: "最大弹药必须是非负整数。",
  validationReloadEvery: "装填间隔至少为 1。",
  validationReloadRounds: "装填回合数至少为 1。",
  validationObstacleDensity: "障碍密度必须在 0–100% 之间，且以 0.01% 为步长。",
  validationBoardSize: `棋盘尺寸必须是 ${PRACTICE_LIMITS.boardSizeMin} 到 ${PRACTICE_LIMITS.boardSizeMax} 之间的整数。`,
  validationMinSpawnDistance:
    "最小出生距离必须是非负整数，且不超过当前棋盘和玩家数量对应的几何上限。",
  validationMaxRounds: `最大回合数必须是 ${PRACTICE_LIMITS.maxRoundsMin} 到 ${PRACTICE_LIMITS.maxRoundsMax} 之间的整数。`,
  validationLayoutAttempts: `地图布局尝试次数必须在 ${PRACTICE_LIMITS.maxLayoutAttemptsMin} 到 ${PRACTICE_LIMITS.maxLayoutAttemptsMax} 之间。`,
  practiceLayoutUnavailable:
    "这些设置与种子下找不到有效的出生布局。请尝试更换种子、减少障碍或玩家，或降低最小出生距离。",
  validationDamageRange: "伤害射程必须在 1 到 6 之间。",
  validationCollisionDamage: "碰撞伤害必须是非负整数。",
  validationIllegalPenalty: "非法行动惩罚必须是非负整数。",
  validationIllegalMinHp: "非法行动生命下限必须是非负整数。",
  validationGeneric: "设置无效，请检查输入值后重试。",
};

export const MESSAGES: Record<
  Language,
  Record<MessageKey, string>
> = {
  en: EN_MESSAGES,
  "zh-CN": ZH_CN_MESSAGES,
};

export function t(
  language: Language,
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const template = MESSAGES[language][key] ?? MESSAGES.en[key];
  if (params === undefined) {
    return template;
  }
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : match,
  );
}

export function otherLanguage(language: Language): Language {
  return language === "en" ? "zh-CN" : "en";
}

function isLanguage(value: unknown): value is Language {
  return value === "en" || value === "zh-CN";
}

export function resolveInitialLanguage(options?: {
  readonly stored?: unknown;
  // Browser language is intentionally ignored: first visit is always English.
  readonly browserLanguage?: string | null;
}): Language {
  const stored = options?.stored;
  return isLanguage(stored) ? stored : "en";
}

interface StorageReader {
  getItem(key: string): string | null;
}

interface StorageWriter {
  setItem(key: string, value: string): void;
}

export function readStoredLanguage(
  storage?: StorageReader | null,
): Language | null {
  if (storage === null || storage === undefined) {
    return null;
  }
  try {
    const stored = storage.getItem(LANGUAGE_STORAGE_KEY);
    return isLanguage(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function persistLanguage(
  storage: StorageWriter | null | undefined,
  language: Language,
): void {
  if (storage === null || storage === undefined) {
    return;
  }
  try {
    storage.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // Storage can be blocked or full; the in-memory choice still applies.
  }
}

export function getBrowserStorage(): Storage | null {
  try {
    if (typeof window === "undefined") {
      return null;
    }
    return window.localStorage;
  } catch {
    return null;
  }
}

const VALIDATION_FIELD_PATTERNS: ReadonlyArray<
  readonly [RegExp, MessageKey]
> = [
  [/^Seed\b/i, "validationSeed"],
  [/^(?:Player count|playerCount)\b/i, "validationPlayerCount"],
  [/^hp\.max\b/i, "validationHpMax"],
  [/^hp\.starting\b/i, "validationHpStarting"],
  [/^energy\.max\b/i, "validationEnergyMax"],
  [/^energy\.starting\b/i, "validationEnergyStarting"],
  [/^energy\.fireCost\b/i, "validationFireCost"],
  [/^energy\.waitCharge\b/i, "validationWaitCharge"],
  [/^ammo\.max\b/i, "validationAmmoMax"],
  [/^ammo\.starting\b/i, "validationAmmoStarting"],
  [/^ammo\.reloadEvery\b/i, "validationReloadEvery"],
  [/^ammo\.reloadRounds\b/i, "validationReloadRounds"],
  [/^map\.obstacleDensityBps\b/i, "validationObstacleDensity"],
  [/^map\.obstacleRatio\b/i, "validationObstacleDensity"],
  [/^(?:map\.)?minSpawnDistance\b/i, "validationMinSpawnDistance"],
  [/^(?:map\.)?maxLayoutAttempts\b/i, "validationLayoutAttempts"],
  [/^boardSize\b/i, "validationBoardSize"],
  [/^maxRounds\b/i, "validationMaxRounds"],
  [/^damage\.range\b/i, "validationDamageRange"],
  [/^(?:movement|damage)\.collisionDamageHp\b/i, "validationCollisionDamage"],
  [/^illegal\.penaltyHp\b/i, "validationIllegalPenalty"],
  [/^illegal\.minHp\b/i, "validationIllegalMinHp"],
];

export function localizeValidationError(
  rawMessage: string,
  language: Language,
): string {
  for (const [pattern, key] of VALIDATION_FIELD_PATTERNS) {
    if (pattern.test(rawMessage)) {
      return t(language, key);
    }
  }
  return t(language, "validationGeneric");
}
