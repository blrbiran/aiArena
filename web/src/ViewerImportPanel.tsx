import { useId } from "react";

import { t, type Language } from "./i18n.ts";
import {
  viewerImportDriverLabel,
  viewerImportErrorMessage,
  type ImportedViewerMatch,
  type ViewerImportError,
} from "./viewer-import.ts";
import "./viewer-import.css";

export type ViewerImportOrigin = "file" | "saved-match";

export interface ViewerImportPanelProps {
  readonly language: Language;
  readonly error: ViewerImportError | null;
  readonly imported: ImportedViewerMatch | null;
  readonly origin?: ViewerImportOrigin | null;
  readonly onFileSelected: (file: File) => void;
  readonly onExitImported: () => void;
}

/**
 * Play-page `ai-arena-viewer-export/1` reader/import UI. Local file input reads
 * locally only (no fetch/upload); direct saved-match replay is identified by
 * `origin="saved-match"` and exits back to History. Both paths use the same
 * viewer validation/authority: authenticity is never claimed, and a declared
 * driver kind is labelled declared rather than proof.
 */
export function ViewerImportPanel({
  language,
  error,
  imported,
  origin = null,
  onFileSelected,
  onExitImported,
}: ViewerImportPanelProps) {
  const titleId = useId();
  const fileId = useId();
  const savedMatch = imported !== null && origin === "saved-match";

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
      <p className="viewer-import-hint">
        {t(
          language,
          savedMatch ? "viewerImportSavedMatchHint" : "viewerImportHint",
        )}
      </p>
      <p className="viewer-import-note">
        {t(
          language,
          savedMatch
            ? "viewerImportSavedMatchNote"
            : "viewerImportNoNetworkNote",
        )}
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

      {imported === null ? null : (
        <div className="viewer-import-active" data-viewer-import-active>
          <strong>
            {t(
              language,
              savedMatch
                ? "viewerImportSavedMatchTitle"
                : "viewerImportImportedTitle",
            )}
          </strong>
          <p>
            {t(
              language,
              savedMatch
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
              savedMatch ? "viewerImportExitSavedMatch" : "viewerImportExit",
            )}
          </button>
        </div>
      )}
    </section>
  );
}
