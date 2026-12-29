import type { Language } from "./i18n.ts";
import { navigationText } from "./navigation-i18n.ts";

export interface LandingPageProps {
  readonly language: Language;
  readonly onStartPractice: () => void;
  readonly onOpenPlay: () => void;
  readonly onOpenSettings: () => void;
  readonly onOpenModelMatches: () => void;
  readonly onOpenHistory: () => void;
  readonly onOpenLeaderboard: () => void;
}

export function LandingPage({
  language,
  onStartPractice,
  onOpenPlay,
  onOpenSettings,
  onOpenModelMatches,
  onOpenHistory,
  onOpenLeaderboard,
}: LandingPageProps) {
  const text = navigationText(language);
  return (
    <main
      className="landing-page"
      aria-labelledby="landing-title"
      data-page="home"
    >
      <header className="landing-hero">
        <p className="eyebrow">{text.landingEyebrow}</p>
        <h1 id="landing-title">{text.landingTitle}</h1>
        <p className="lede">{text.landingLede}</p>
      </header>
      <div className="landing-grid">
        <section
          className="landing-card landing-card-practice"
          aria-labelledby="landing-practice-title"
          data-landing-section="practice"
        >
          <p className="eyebrow">{text.practiceEyebrow}</p>
          <h2 id="landing-practice-title">{text.practiceTitle}</h2>
          <p className="landing-card-body">{text.practiceBody}</p>
          <div className="landing-actions">
            <button
              type="button"
              className="btn btn-start landing-primary-action"
              data-action="start-offline-practice"
              onClick={onStartPractice}
            >
              {text.practiceStart}
            </button>
            <button
              type="button"
              className="btn btn-control"
              data-action="open-board"
              onClick={onOpenPlay}
            >
              {text.practiceOpenBoard}
            </button>
            <button
              type="button"
              className="btn btn-control"
              data-action="practice-settings"
              onClick={onOpenSettings}
            >
              {text.practiceSettings}
            </button>
          </div>
          <p className="landing-note">{text.practiceLocalNote}</p>
        </section>

        <section
          className="landing-card"
          aria-labelledby="landing-model-title"
          data-landing-section="model"
        >
          <p className="eyebrow">{text.modelEyebrow}</p>
          <h2 id="landing-model-title">{text.modelTitle}</h2>
          <p className="landing-card-body">{text.modelBody}</p>
          <div className="landing-actions">
            <button
              type="button"
              className="btn btn-ink"
              data-action="open-approved-templates"
              onClick={onOpenModelMatches}
            >
              {text.modelOpen}
            </button>
          </div>
        </section>

        <section
          className="landing-card"
          aria-labelledby="landing-history-title"
          data-landing-section="history"
        >
          <p className="eyebrow">{text.historyEyebrow}</p>
          <h2 id="landing-history-title">{text.historyTitle}</h2>
          <p className="landing-card-body">{text.historyBody}</p>
          <div className="landing-actions">
            <button
              type="button"
              className="btn btn-control"
              data-action="open-history"
              onClick={onOpenHistory}
            >
              {text.historyOpen}
            </button>
          </div>
        </section>

        <section
          className="landing-card"
          aria-labelledby="landing-leaderboard-title"
          data-landing-section="leaderboard"
        >
          <p className="eyebrow">{text.leaderboardEyebrow}</p>
          <h2 id="landing-leaderboard-title">{text.leaderboardTitle}</h2>
          <p className="landing-card-body">{text.leaderboardBody}</p>
          <div className="landing-actions">
            <button
              type="button"
              className="btn btn-control"
              data-action="open-leaderboard"
              onClick={onOpenLeaderboard}
            >
              {text.leaderboardOpen}
            </button>
          </div>
        </section>
      </div>
    </main>
  );
}

export default LandingPage;
