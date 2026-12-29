import { useId, useState } from "react";

import { BatchResults } from "./BatchResults.tsx";
import "./BenchmarkPage.css";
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
    lede: "Load a local summary.json emitted by scripts/run-script-batch.ts as text. The original evidence and intervals are displayed as given; ratings are never recalculated here.",
    notice:
      "Offline script summary — NOT verified logs and NOT a model ranking.",
    privacyNote:
      "The file is read locally as text and never uploaded, fetched, or executed. Match and player-config drafts on the other pages stay untouched.",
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
    empty: "No script-batch summary loaded yet.",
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
    lede: "以文本方式载入 scripts/run-script-batch.ts 生成的本地 summary.json。原始证据与区间按原样显示，此处不会重新计算评分。",
    notice: "离线脚本摘要 — 不是经过验证的日志，也不是模型排名。",
    privacyNote:
      "文件仅在本地按文本读取，不会上传、获取或执行任何内容；其他页面的对局与玩家配置草稿不受影响。",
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
    empty: "尚未载入脚本批处理摘要。",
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

export interface BenchmarkUiState {
  readonly imported: BenchmarkImportState | null;
  readonly error: BenchmarkUiError | null;
  readonly pasteText: string;
}

export interface BenchmarkPageProps {
  readonly language?: BenchmarkPageLanguage;
  readonly initialSummaryText?: string;
  readonly state?: BenchmarkUiState;
  readonly onStateChange?: (next: BenchmarkUiState) => void;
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

export function BenchmarkPage({
  language = "en",
  initialSummaryText,
  state: controlledState,
  onStateChange,
}: BenchmarkPageProps) {
  const labels = benchmarkPageLabels(language);
  const pasteId = useId();
  const [internalUi, setInternalUi] = useState<BenchmarkUiState>(() =>
    createBenchmarkUiState(initialSummaryText),
  );
  const ui = controlledState ?? internalUi;
  const updateUi = (
    updater: (current: BenchmarkUiState) => BenchmarkUiState,
  ) => {
    if (controlledState !== undefined && onStateChange !== undefined) {
      onStateChange(updater(controlledState));
    } else {
      setInternalUi(updater);
    }
  };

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
    importText(ui.pasteText, null);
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
        className="benchmark-import"
        aria-labelledby="benchmark-import-title"
      >
        <h2 id="benchmark-import-title">{labels.importTitle}</h2>
        <div className="benchmark-import-grid">
          <label className="benchmark-picker" htmlFor="benchmark-file-input">
            <span className="benchmark-field-label">{labels.pickerLabel}</span>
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

      {ui.imported === null ? (
        <p className="benchmark-empty">{labels.empty}</p>
      ) : (
        <section
          className="benchmark-loaded"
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
    </main>
  );
}

export default BenchmarkPage;
