import type { RoundActorDetail } from "./arena-frame.ts";
import { t, type Language, type MessageKey } from "./i18n.ts";

export interface RoundDetailsTableProps {
  readonly round: number;
  readonly details: readonly RoundActorDetail[];
  readonly language?: Language;
}

/**
 * Responsive round-details table: retains real table/caption/header/rowheader/
 * cell semantics while stacking each actor row as wrapped label/value pairs so
 * all fields stay visible at sidebar and 375px widths without horizontal scroll.
 */
export function RoundDetailsTable({
  round,
  details,
  language = "en",
}: RoundDetailsTableProps) {
  const tr = (key: MessageKey): string => t(language, key);
  return (
    <div className="round-table-wrap">
      <table className="round-details-table" role="table">
        <caption className="sr-only">
          {t(language, "roundCaption", { round })}
        </caption>
        <thead className="sr-only round-details-thead">
          <tr role="row">
            <th scope="col" role="columnheader">
              {tr("colActor")}
            </th>
            <th scope="col" role="columnheader">
              {tr("colAction")}
            </th>
            <th scope="col" role="columnheader">
              {tr("colReason")}
            </th>
            <th scope="col" role="columnheader">
              {tr("colResult")}
            </th>
          </tr>
        </thead>
        <tbody>
          {details.map((detail) => (
            <tr key={detail.actorId} role="row">
              <th
                scope="row"
                role="rowheader"
                data-label={tr("colActor")}
              >
                <span className="round-cell-value">
                  {detail.actorId.toUpperCase()}
                </span>
              </th>
              <td role="cell" data-label={tr("colAction")}>
                <span className="round-cell-value">
                  {detail.actionLabel}
                </span>
              </td>
              <td
                role="cell"
                data-label={tr("colReason")}
                className="reason-cell"
              >
                <span className="round-cell-value">{detail.reason}</span>
              </td>
              <td role="cell" data-label={tr("colResult")}>
                <span className="round-cell-value">{detail.result}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default RoundDetailsTable;
