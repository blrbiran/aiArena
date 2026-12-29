import { useId } from "react";

import { t, type Language } from "./i18n.ts";
import {
  viewerImportDriverLabel,
  viewerImportErrorMessage,
  type ImportedViewerMatch,
  type ViewerImportError,
} from "./viewer-import.ts";
import "./viewer-import.css";

export type ViewerImportOrigin = "file" | "saved-match" | "demo";

export interface ViewerImportPanelProps {
  readonly language: Language;
  readonly error: ViewerImportError | null;
  readonly onFileSelected: (file: File) => void;
}

export interface ViewerReplayStatusPanelProps {
  readonly language: Language;
  readonly imported: ImportedViewerMatch | null;
  readonly origin?: ViewerImportOrigin | null;
  readonly onExitImported: () => void;
}

/**
 * History-only optional/advanced external replay importer for
 * `ai-arena-viewer-export/1` spectator JSON. File input reads locally only
 * (no fetch/upload). Direct saved-match replay and provenance/exit status are
 * shown on the Play board by `ViewerReplayStatusPanel`.
 */
export function ViewerImportPanel({
  language,
  error,
  onFileSelected,
}: ViewerImportPanelProps) {
  const titleId = useId();
  const fileId = useId();

  return (
    <section
      className="viewer-import"
      aria-labelledby={titleId}
      data-section="viewer-import"
    >
      <div className="viewer-import-head">
        <div>
          <p className="eyebrow">{t(language, "viewerImportEyebrow")}</p>
          <h2 id={titleId}>{t(language, "viewerImportTitle")}</h2>
        </div>
      </div>
      <p className="viewer-import-hint">{t(language, "viewerImportHint")}</p>
      <p className="viewer-import-note">
        {t(language, "viewerImportNoNetworkNote")}
      </p>

      <label className="viewer-import-file" htmlFor={fileId}>
        <span>{t(language, "viewerImportFileLabel")}</span>
        <input
          id={fileId}
          type="file"
          name="viewer-import-file"
          accept=".json,application/json"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file !== undefined) {
              onFileSelected(file);
            }
          }}
        />
      </label>

      {error === null ? null : (
        <div
          className="viewer-import-error"
          role="alert"
          data-viewer-import-error={error.code}
        >
          <strong>{t(language, "viewerImportErrorTitle")}</strong>
          <p>{viewerImportErrorMessage(error, language)}</p>
        </div>
      )}
    </section>
  );
}

/**
 * Play-board replay provenance/exit state only. It contains no file-import
 * controls; external file import lives in the optional History disclosure.
 */
export function ViewerReplayStatusPanel({
  language,
  imported,
  origin = null,
  onExitImported,
}: ViewerReplayStatusPanelProps) {
  const titleId = useId();
  if (imported === null) {
    return null;
  }
  const savedMatch = origin === "saved-match";
  const demo = origin === "demo";
  return (
    <section
      className="viewer-import viewer-import-status"
      aria-labelledby={titleId}
      data-section="viewer-replay-status"
    >
      <div className="viewer-import-head">
        <div>
          <p className="eyebrow">
            {t(
              language,
              demo
                ? "viewerImportDemoEyebrow"
                : savedMatch
                  ? "viewerImportSavedMatchEyebrow"
                  : "viewerImportEyebrow",
            )}
          </p>
          <h2 id={titleId}>
            {t(
              language,
              demo
                ? "viewerImportDemoTitle"
                : savedMatch
                  ? "viewerImportSavedMatchTitle"
                  : "viewerImportImportedTitle",
            )}
          </h2>
        </div>
      </div>
      <p className="viewer-import-note">
        {t(
          language,
          demo
            ? "viewerImportDemoNote"
            : savedMatch
              ? "viewerImportSavedMatchNote"
              : "viewerImportNoNetworkNote",
        )}
      </p>

      <div className="viewer-import-active" data-viewer-import-active>
        <p>
          {t(
            language,
            demo
              ? "viewerImportDemoAuthenticity"
              : savedMatch
                ? "viewerImportSavedMatchAuthenticity"
                : "viewerImportAuthenticity",
          )}
        </p>
        <p>{viewerImportDriverLabel(imported.metadata, language)}</p>
        <p>
          {t(language, "viewerImportSource", {
            schema: imported.metadata.sourceLogSchema,
            seed: imported.seed,
            players: imported.playerCount,
            rounds: imported.replay.rounds.length,
          })}
        </p>
        <button
          type="button"
          className="btn btn-ink"
          data-action="exit-imported-replay"
          onClick={onExitImported}
        >
          {t(
            language,
            demo
              ? "viewerImportExitDemo"
              : savedMatch
                ? "viewerImportExitSavedMatch"
                : "viewerImportExit",
          )}
        </button>
      </div>
    </section>
  );
}
