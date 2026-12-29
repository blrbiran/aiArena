import { useId } from "react";

import { PlayerSettings } from "./PlayerSettings.tsx";
import {
  formatPlayerConfigIssue,
  playerConfigSettingsLabels,
} from "./player-config-settings.ts";
import type {
  PlayerConfigImportStatus,
  PlayerConfigLanguage,
} from "./player-config-settings.ts";
import type { ConfigIssue, PlayerConfig } from "../../src/player-config.ts";
import type { PlayerPresetNotice } from "./player-mode-presets.ts";
import "./player-config-settings.css";

export interface PlayerConfigSettingsSectionProps {
  readonly draft: PlayerConfig;
  readonly onDraftChange: (next: PlayerConfig) => void;
  readonly jsonText: string;
  readonly onJsonTextChange: (text: string) => void;
  readonly errors: readonly ConfigIssue[];
  readonly status: PlayerConfigImportStatus;
  readonly exportedJson: string | null;
  readonly canExport: boolean;
  readonly onLoadJson: () => void;
  readonly onImportFile: (file: File) => void;
  readonly onExport: () => void;
  readonly language: PlayerConfigLanguage;
  readonly presetNotice?: PlayerPresetNotice;
  readonly onApplyScriptPreset?: () => void;
  readonly onApplyFourModelPreset?: () => void;
}

/**
 * Settings-page integration for the player configuration draft.
 *
 * Mounted inside the existing grouped Settings page (no new top tab). Reuses
 * `PlayerSettings` for field editing and the shared `src/player-config.ts`
 * validator/normalizer through `player-config-settings.ts`. Draft/export is
 * labelled CLI configuration export (--driver fake / --driver openai); Web
 * Start on the Play page remains local Script-only.
 */
export function PlayerConfigSettingsSection({
  draft,
  onDraftChange,
  jsonText,
  onJsonTextChange,
  errors,
  status,
  exportedJson,
  canExport,
  onLoadJson,
  onImportFile,
  onExport,
  language,
  presetNotice = "idle",
  onApplyScriptPreset,
  onApplyFourModelPreset,
}: PlayerConfigSettingsSectionProps) {
  const text = playerConfigSettingsLabels(language);
  const titleId = useId();
  const jsonId = useId();
  const fileId = useId();
  const exportId = useId();

  const statusText =
    status === "loaded"
      ? text.statusLoaded
      : status === "exported"
        ? text.statusExported
        : status === "error"
          ? text.statusError
          : text.statusIdle;
  const presetNoticeText =
    presetNotice === "needs_model_profile"
      ? text.missingProfileGuidance
      : presetNotice === "script_applied"
        ? text.scriptPresetNotice
        : presetNotice === "model_applied"
          ? text.fourModelPresetNotice
          : null;

  return (
    <fieldset
      className="settings-group player-config-settings"
      aria-labelledby={titleId}
      data-section="player-config-settings"
    >
      <legend>{text.groupLegend}</legend>
      <div className="player-config-settings-head">
        <p className="eyebrow">{text.eyebrow}</p>
        <h2 id={titleId}>{text.title}</h2>
        <p className="lede">{text.lede}</p>
      </div>

      <div className="player-config-settings-notes">
        <p
          className="player-config-settings-note is-warn"
          data-note="cli-config-export"
        >
          {text.fakeCliOnlyNote}
        </p>
        <p className="player-config-settings-note" data-note="start-local">
          {text.startLocalNote}
        </p>
        <p className="player-config-settings-note" data-note="fixed-team">
          {text.fixedTeamNote}
        </p>
        <p className="player-config-settings-note" data-note="privacy">
          {text.privacyNote}
        </p>
      </div>

      <div className="player-config-presets" data-section="player-config-presets">
        <h3>{text.presetsLegend}</h3>
        <div className="player-config-presets-actions">
          <button
            type="button"
            className="btn btn-ink"
            data-action="apply-script-preset"
            onClick={onApplyScriptPreset}
          >
            {text.scriptPresetButton}
          </button>
          <button
            type="button"
            className="btn btn-ink"
            data-action="apply-four-model-preset"
            onClick={onApplyFourModelPreset}
          >
            {text.fourModelPresetButton}
          </button>
        </div>
        <p className="player-config-preset-help">{text.presetsHelp}</p>
        {presetNoticeText === null ? null : (
          <p
            className={
              presetNotice === "needs_model_profile"
                ? "player-config-preset-notice is-warn"
                : "player-config-preset-notice"
            }
            role="status"
            data-preset-notice={presetNotice}
          >
            {presetNoticeText}
          </p>
        )}
      </div>

      <PlayerSettings
        config={draft}
        onChange={onDraftChange}
        language={language}
      />

      <div className="player-config-json" data-section="player-config-json">
        <h3>{text.jsonLegend}</h3>

        <label className="player-config-json-field" htmlFor={jsonId}>
          <span>{text.jsonLabel}</span>
          <textarea
            id={jsonId}
            name="player-config-json-input"
            value={jsonText}
            placeholder={text.jsonPlaceholder}
            rows={7}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => onJsonTextChange(event.currentTarget.value)}
          />
        </label>

        <div className="player-config-json-actions">
          <button
            type="button"
            className="btn btn-ink"
            data-action="load-player-config-json"
            onClick={onLoadJson}
          >
            {text.loadJson}
          </button>

          <button
            type="button"
            className="btn btn-ink"
            data-action="export-player-config-json"
            onClick={onExport}
            disabled={!canExport}
          >
            {text.exportButton}
          </button>
        </div>

        <details
          className="player-config-file-advanced"
          data-section="player-config-file-advanced"
        >
          <summary>{text.advancedFileLabel}</summary>
          <label className="player-config-file-field" htmlFor={fileId}>
            <span>{text.fileLabel}</span>
            <input
              id={fileId}
              type="file"
              name="player-config-file"
              accept=".json,application/json"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file !== undefined) {
                  onImportFile(file);
                }
              }}
            />
          </label>
          <p className="player-config-file-hint">{text.fileHint}</p>
        </details>

        {errors.length > 0 ? (
          <div className="player-config-errors" role="alert">
            <strong>{text.errorsTitle}</strong>
            <ul>
              {errors.map((issue, index) => (
                <li
                  key={`${issue.path}:${issue.code}:${index}`}
                  data-error-path={issue.path}
                  data-error-code={issue.code}
                >
                  {formatPlayerConfigIssue(issue, language)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <p className="player-config-status" aria-live="polite">
          {statusText}
        </p>

        <label className="player-config-json-field" htmlFor={exportId}>
          <span>{text.exportedLabel}</span>
          <textarea
            id={exportId}
            name="player-config-export-output"
            value={exportedJson ?? ""}
            placeholder={text.exportedPlaceholder}
            rows={7}
            readOnly
            spellCheck={false}
            autoComplete="off"
          />
        </label>
      </div>
    </fieldset>
  );
}
