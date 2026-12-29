import { useEffect, useId, useRef, useState } from "react";

import type { BenchmarkLibraryReport } from "../../src/benchmark-library-contract.ts";
import { BatchResults } from "./BatchResults.tsx";
import "./BenchmarkPage.css";
import {
  BenchmarkLibraryClientError,
  fetchBenchmarkLibrary,
  type BenchmarkLibraryErrorCode,
  type BenchmarkLibraryFetcher,
} from "./benchmark-library.ts";
import {
  SCRIPT_BATCH_SUMMARY_MAX_BYTES,
  applyScriptBatchText,
  type BenchmarkImportState,
  type ScriptBatchImportError,
} from "./script-batch-summary.ts";

export type BenchmarkPageLanguage = "en" | "zh-CN";
export type BenchmarkUiError = ScriptBatchImportError | "unreadable";

export interface BenchmarkPageLabels {
  readonly navLabel: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly lede: string;
  readonly notice: string;
  readonly privacyNote: string;
  readonly modelRankingTitle: string;
  readonly modelRankingNotice: string;
  readonly libraryTitle: string;
  readonly libraryLede: string;
  readonly libraryLoading: string;
  readonly libraryRefresh: string;
  readonly libraryReportSource: string;
  readonly libraryErrorNetwork: string;
  readonly libraryErrorForbidden: string;
  readonly libraryErrorUnavailable: string;
  readonly libraryErrorInvalidResponse: string;
  readonly advancedImportTitle: string;
  readonly importTitle: string;
  readonly pickerLabel: string;
  readonly pickerHint: string;
  readonly pasteLabel: string;
  readonly pastePlaceholder: string;
  readonly loadPasted: string;
  readonly loadedAria: string;
  readonly loadedFile: string;
  readonly loadedPaste: string;
  readonly sourceLabel: string;
  readonly caveatLabel: string;
  readonly empty: string;
  readonly errors: Readonly<Record<BenchmarkUiError, string>>;
}

export const BENCHMARK_PAGE_LABELS: Readonly<
  Record<BenchmarkPageLanguage, BenchmarkPageLabels>
> = Object.freeze({
  en: Object.freeze({
    navLabel: "Benchmark",
    eyebrow: "Offline script benchmark",
    title: "Script-batch summary",
    lede: "The local benchmark library loads saved summaries from scripts/run-script-batch.ts automatically. Original intervals and caveats are displayed as given; ratings are never recalculated here.",
    notice:
      "Offline script summary — producer-declared script evidence; NOT verified logs (not replay-verified) and NOT a model ranking.",
    privacyNote:
      "Saved reports are read through the same local loopback server; nothing is uploaded, and match/player-config drafts stay untouched. Advanced local file or pasted-text import remains optional.",
    modelRankingTitle: "No eligible model ranking yet",
    modelRankingNotice:
      "No replay-verified model evidence with pinned protocol and condition grouping is available yet. Script-batch summaries below are producer-declared script evidence only and are never substituted for a model leaderboard.",
    libraryTitle: "Saved local reports",
    libraryLede:
      "Saved script-batch summaries load automatically from the local benchmark library. No file chooser or pasted text is required.",
    libraryLoading: "Loading saved local reports…",
    libraryRefresh: "Refresh saved reports",
    libraryReportSource: "Saved local library report",
    libraryErrorNetwork: "Could not reach the local benchmark library.",
    libraryErrorForbidden: "The local benchmark library rejected the request.",
    libraryErrorUnavailable: "The local benchmark library is unavailable.",
    libraryErrorInvalidResponse:
      "The local benchmark library returned invalid data.",
    advancedImportTitle: "Advanced import (local file or pasted text)",
    importTitle: "Import local summary.json",
    pickerLabel: "Choose summary.json",
    pickerHint:
      "Local text file only (max {maxKb} KB); nothing is uploaded.",
    pasteLabel: "Or paste summary.json text",
    pastePlaceholder:
      '{"schema":"ai-arena-script-batch/1","evidenceKind":"script",...}',
    loadPasted: "Load pasted text",
    loadedAria: "Imported script-batch summary",
    loadedFile: "Loaded file: {name}",
    loadedPaste: "Loaded pasted summary text.",
    sourceLabel: "Summary source",
    caveatLabel: "Original summary caveat",
    empty:
      "No script-batch summary loaded yet. Saved local reports will appear here automatically.",
    errors: Object.freeze({
      invalid_json: "Input is not valid JSON.",
      invalid_shape: "Summary has an unexpected shape.",
      invalid_schema:
        "Only ai-arena-script-batch/1 summaries are supported.",
      invalid_evidence:
        "Only script-only summaries are supported (model runs are rejected).",
      invalid_values:
        "Summary contains out-of-range or inconsistent values.",
      bounds_exceeded:
        "Summary exceeds allowed seed, participant, game, or round bounds.",
      too_large: "Summary file is too large (max {maxKb} KB).",
      unreadable: "The local file could not be read.",
    }),
  }),
  "zh-CN": Object.freeze({
    navLabel: "基准测试",
    eyebrow: "离线脚本基准测试",
    title: "脚本批处理摘要",
    lede: "本机基准库会自动载入 scripts/run-script-batch.ts 保存的摘要；原始区间与说明按原样显示，此处不会重新计算评分。",
    notice:
      "离线脚本摘要 — 仅由生成器声明的脚本证据；不是经过验证的日志（非回放验证），也不是模型排名。",
    privacyNote:
      "已保存报告通过同一本机回环服务读取，不会上传，也不会改动对局或玩家配置草稿；高级本地文件或粘贴导入仍为可选项。",
    modelRankingTitle: "暂无合格模型排名",
    modelRankingNotice:
      "当前还没有按协议与比较条件分组且经过回放验证的模型证据。下方脚本批处理摘要只是生成器声明的脚本证据，绝不会替代模型排行榜。",
    libraryTitle: "本机已保存报告",
    libraryLede:
      "本机基准库会自动载入已保存的脚本批处理摘要，常规使用无需选择文件或粘贴文本。",
    libraryLoading: "正在载入本机已保存报告…",
    libraryRefresh: "刷新已保存报告",
    libraryReportSource: "本机基准库保存的报告",
    libraryErrorNetwork: "无法连接本机基准库。",
    libraryErrorForbidden: "本机基准库拒绝了该请求。",
    libraryErrorUnavailable: "本机基准库不可用。",
    libraryErrorInvalidResponse: "本机基准库返回了无效数据。",
    advancedImportTitle: "高级导入（本地文件或粘贴文本）",
    importTitle: "导入本地 summary.json",
    pickerLabel: "选择 summary.json",
    pickerHint: "仅限本地文本文件（最大 {maxKb} KB）；不会上传。",
    pasteLabel: "或粘贴 summary.json 文本",
    pastePlaceholder:
      '{"schema":"ai-arena-script-batch/1","evidenceKind":"script",...}',
    loadPasted: "载入粘贴文本",
    loadedAria: "已导入的脚本批处理摘要",
    loadedFile: "已载入文件：{name}",
    loadedPaste: "已载入粘贴的摘要文本。",
    sourceLabel: "摘要来源",
    caveatLabel: "原始摘要说明",
    empty:
      "尚未载入脚本批处理摘要。本机已保存报告会自动显示在这里。",
    errors: Object.freeze({
      invalid_json: "输入不是有效的 JSON。",
      invalid_shape: "摘要结构不符合预期。",
      invalid_schema: "仅支持 ai-arena-script-batch/1 摘要。",
      invalid_evidence: "仅支持纯脚本摘要（模型运行结果会被拒绝）。",
      invalid_values: "摘要包含超出范围或不一致的值。",
      bounds_exceeded:
        "摘要超出允许的种子、参与者、对局或回合数量上限。",
      too_large: "摘要文件过大（最大 {maxKb} KB）。",
      unreadable: "无法读取本地文件。",
    }),
  }),
});

export function benchmarkPageLabels(
  language: BenchmarkPageLanguage,
): BenchmarkPageLabels {
  return BENCHMARK_PAGE_LABELS[language] ?? BENCHMARK_PAGE_LABELS.en;
}

function formatLabel(template: string, name: string, value: string): string {
  return template.replace(`{${name}}`, value);
}

function formatError(
  labels: BenchmarkPageLabels,
  error: BenchmarkUiError,
): string {
  const maxKb = String(
    Math.max(1, Math.round(SCRIPT_BATCH_SUMMARY_MAX_BYTES / 1024)),
  );
  return formatLabel(labels.errors[error], "maxKb", maxKb);
}

export interface BenchmarkLibraryUiState {
  readonly status: "loading" | "ready" | "error";
  readonly reports: readonly BenchmarkLibraryReport[];
  readonly error: BenchmarkLibraryErrorCode | null;
}

export interface BenchmarkUiState {
  readonly imported: BenchmarkImportState | null;
  readonly error: BenchmarkUiError | null;
  readonly pasteText: string;
  readonly library?: BenchmarkLibraryUiState;
}

export interface BenchmarkPageProps {
  readonly language?: BenchmarkPageLanguage;
  readonly initialSummaryText?: string;
  readonly state?: BenchmarkUiState;
  readonly onStateChange?: (next: BenchmarkUiState) => void;
  readonly fetcher?: BenchmarkLibraryFetcher;
}

export function createBenchmarkUiState(
  initialSummaryText?: string,
): BenchmarkUiState {
  if (initialSummaryText === undefined) {
    return { imported: null, error: null, pasteText: "" };
  }
  const applied = applyScriptBatchText(null, initialSummaryText, null);
  return {
    imported: applied.state,
    error: applied.error,
    pasteText: "",
  };
}

function libraryErrorText(
  labels: BenchmarkPageLabels,
  code: BenchmarkLibraryErrorCode | null,
): string {
  switch (code) {
    case "network":
      return labels.libraryErrorNetwork;
    case "forbidden":
      return labels.libraryErrorForbidden;
    case "invalid_response":
      return labels.libraryErrorInvalidResponse;
    case "unavailable":
    default:
      return labels.libraryErrorUnavailable;
  }
}

export function BenchmarkPage({
  language = "en",
  initialSummaryText,
  state: controlledState,
  onStateChange,
  fetcher,
}: BenchmarkPageProps) {
  const labels = benchmarkPageLabels(language);
  const pasteId = useId();
  const [internalUi, setInternalUi] = useState<BenchmarkUiState>(() =>
    createBenchmarkUiState(initialSummaryText),
  );
  const ui = controlledState ?? internalUi;
  const latestUiRef = useRef<BenchmarkUiState>(ui);
  latestUiRef.current = ui;
  const updateUi = (
    updater: (current: BenchmarkUiState) => BenchmarkUiState,
  ) => {
    const next = updater(latestUiRef.current);
    latestUiRef.current = next;
    if (controlledState !== undefined && onStateChange !== undefined) {
      onStateChange(next);
    } else {
      setInternalUi(next);
    }
  };

  const loadLibrary = async (
    stillActive: () => boolean = () => true,
  ): Promise<void> => {
    if (!stillActive()) {
      return;
    }
    updateUi((current) => ({
      ...current,
      library: {
        status: "loading",
        reports: current.library?.reports ?? [],
        error: null,
      },
    }));
    try {
      const data = await fetchBenchmarkLibrary(fetcher);
      if (!stillActive()) {
        return;
      }
      updateUi((current) => ({
        ...current,
        library: {
          status: "ready",
          reports: data.reports,
          error: null,
        },
      }));
    } catch (error) {
      if (!stillActive()) {
        return;
      }
      const code: BenchmarkLibraryErrorCode =
        error instanceof BenchmarkLibraryClientError
          ? error.code
          : "unavailable";
      updateUi((current) => ({
        ...current,
        library: {
          status: "error",
          reports: current.library?.reports ?? [],
          error: code,
        },
      }));
    }
  };

  useEffect(() => {
    let active = true;
    if (latestUiRef.current.library?.status !== "ready") {
      void loadLibrary(() => active);
    }
    return () => {
      active = false;
    };
    // Load the saved library once for the current fetcher; explicit refresh
    // remains available without polling or replaying match logs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher]);

  const importText = (text: string, sourceName: string | null) => {
    updateUi((current) => {
      const applied = applyScriptBatchText(current.imported, text, sourceName);
      if (applied.error !== null) {
        return { ...current, error: applied.error };
      }
      return { ...current, imported: applied.state, error: null };
    });
  };

  const loadPastedText = () => {
    importText(latestUiRef.current.pasteText, null);
  };

  const importFile = (file: File | null) => {
    if (file === null) {
      return;
    }
    if (file.size > SCRIPT_BATCH_SUMMARY_MAX_BYTES) {
      updateUi((current) => ({ ...current, error: "too_large" }));
      return;
    }
    void file.text().then(
      (text) => {
        importText(text, file.name);
      },
      () => {
        updateUi((current) => ({ ...current, error: "unreadable" }));
      },
    );
  };

  const library = ui.library;
  const libraryReports = library?.reports ?? [];
  const libraryStatus = library?.status ?? "idle";

  return (
    <main className="benchmark-page" aria-labelledby="benchmark-title">
      <header className="benchmark-head">
        <p className="benchmark-eyebrow">{labels.eyebrow}</p>
        <h1 id="benchmark-title">{labels.title}</h1>
        <p className="benchmark-lede">{labels.lede}</p>
      </header>

      <p className="benchmark-notice" role="note">
        {labels.notice}
      </p>
      <p className="benchmark-privacy">{labels.privacyNote}</p>

      <section
        className="benchmark-model-ranking"
        aria-labelledby="benchmark-model-ranking-title"
      >
        <h2 id="benchmark-model-ranking-title">
          {labels.modelRankingTitle}
        </h2>
        <p>{labels.modelRankingNotice}</p>
      </section>

      <section
        className="benchmark-library"
        aria-labelledby="benchmark-library-title"
      >
        <div className="benchmark-library-head">
          <h2 id="benchmark-library-title">{labels.libraryTitle}</h2>
          <button
            type="button"
            className="btn btn-control"
            onClick={() => {
              void loadLibrary();
            }}
            disabled={libraryStatus === "loading"}
          >
            {labels.libraryRefresh}
          </button>
        </div>
        <p className="benchmark-library-lede">{labels.libraryLede}</p>

        {libraryStatus === "loading" && libraryReports.length === 0 ? (
          <p role="status" className="benchmark-library-loading">
            {labels.libraryLoading}
          </p>
        ) : null}
        {libraryStatus === "error" ? (
          <p className="benchmark-error" role="alert">
            {libraryErrorText(labels, library?.error ?? null)}
          </p>
        ) : null}
        {libraryReports.length === 0 &&
        libraryStatus !== "loading" &&
        libraryStatus !== "error" ? (
          <p className="benchmark-empty">{labels.empty}</p>
        ) : null}
        {libraryReports.map((report) => (
          <section
            key={report.id}
            className="benchmark-loaded benchmark-library-report"
            aria-label={labels.loadedAria}
          >
            <p className="benchmark-source">
              <span className="benchmark-source-label">
                {labels.sourceLabel}:
              </span>{" "}
              <span>
                {labels.libraryReportSource} ({report.id})
              </span>
            </p>
            <BatchResults
              {...report.summary.results}
              language={language}
            />
            {report.summary.caveat === null ? null : (
              <p className="benchmark-caveat">
                <strong>{labels.caveatLabel}:</strong>{" "}
                <span>{report.summary.caveat}</span>
              </p>
            )}
          </section>
        ))}
      </section>

      {ui.imported === null ? null : (
        <section
          className="benchmark-loaded benchmark-imported-report"
          aria-label={labels.loadedAria}
        >
          <p className="benchmark-source">
            <span className="benchmark-source-label">
              {labels.sourceLabel}:
            </span>{" "}
            <span>
              {ui.imported.sourceName === null
                ? labels.loadedPaste
                : formatLabel(
                    labels.loadedFile,
                    "name",
                    ui.imported.sourceName,
                  )}
            </span>
          </p>
          <BatchResults
            {...ui.imported.summary.results}
            language={language}
          />
          {ui.imported.summary.caveat === null ? null : (
            <p className="benchmark-caveat">
              <strong>{labels.caveatLabel}:</strong>{" "}
              <span>{ui.imported.summary.caveat}</span>
            </p>
          )}
        </section>
      )}

      <details className="benchmark-advanced-import">
        <summary>{labels.advancedImportTitle}</summary>
        <section
          className="benchmark-import"
          aria-labelledby="benchmark-import-title"
        >
          <h2 id="benchmark-import-title">{labels.importTitle}</h2>
          <div className="benchmark-import-grid">
            <label className="benchmark-picker" htmlFor="benchmark-file-input">
              <span className="benchmark-field-label">
                {labels.pickerLabel}
              </span>
              <input
                id="benchmark-file-input"
                type="file"
                accept=".json,application/json"
                onChange={(event) => {
                  const input = event.currentTarget;
                  const file = input.files?.[0] ?? null;
                  importFile(file);
                  input.value = "";
                }}
              />
              <span className="benchmark-hint">
                {formatLabel(
                  labels.pickerHint,
                  "maxKb",
                  String(
                    Math.max(
                      1,
                      Math.round(SCRIPT_BATCH_SUMMARY_MAX_BYTES / 1024),
                    ),
                  ),
                )}
              </span>
            </label>

            <div className="benchmark-paste">
              <label className="benchmark-field-label" htmlFor={pasteId}>
                {labels.pasteLabel}
              </label>
              <textarea
                id={pasteId}
                rows={4}
                value={ui.pasteText}
                placeholder={labels.pastePlaceholder}
                onChange={(event) =>
                  updateUi((current) => ({
                    ...current,
                    pasteText: event.currentTarget.value,
                  }))
                }
              />
              <button
                type="button"
                className="btn btn-ink"
                onClick={loadPastedText}
                disabled={ui.pasteText.trim().length === 0}
              >
                {labels.loadPasted}
              </button>
            </div>
          </div>

          {ui.error === null ? null : (
            <p className="benchmark-error" role="alert">
              {formatError(labels, ui.error)}
            </p>
          )}
        </section>
      </details>
    </main>
  );
}

export default BenchmarkPage;
