import type { ProbeReport } from "../lib/types";
import { ERROR_TEXT_CLASS } from "../lib/integrations/styles";

/**
 * The raw response beside what Wilkes made of it.
 *
 * Both halves are shown because either one alone is unactionable: the results
 * cannot say which key a selector missed, and the response cannot say which
 * field was looking for it.
 */
export default function ProbeReportView({ report }: { report: ProbeReport }) {
  return (
    <div className="space-y-2 border-t border-[var(--border-main)] pt-2.5">
      {report.error ? (
        <div role="alert" className="space-y-1">
          <p className="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
            Error
          </p>
          <pre className={`${ERROR_TEXT_CLASS} font-mono whitespace-pre-wrap break-words`}>
            {report.error}
          </pre>
        </div>
      ) : (
        <p
          className={report.ok ? "text-xs text-[var(--text-main)]" : ERROR_TEXT_CLASS}
        >
          {report.ok
            ? `Mapped ${report.results.length} record${report.results.length === 1 ? "" : "s"} with nothing left over.`
            : `Mapped ${report.results.length} record${report.results.length === 1 ? "" : "s"}, with ${report.issues.length} value${report.issues.length === 1 ? "" : "s"} it could not use.`}
        </p>
      )}

      {report.request_url && (
        <div className="space-y-1">
          <p className="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
            Request URL
          </p>
          <p className="text-[10px] font-mono text-[var(--text-muted)] break-all">
            {report.request_url}
          </p>
        </div>
      )}

      {report.issues.length > 0 && (
        <ul className="space-y-1">
          {report.issues.map((issue, index) => (
            <li
              key={`${issue.record}-${issue.field}-${index}`}
              className={ERROR_TEXT_CLASS}
            >
              record {issue.record}, {issue.field}
              {issue.selector ? ` (${issue.selector})` : ""}: {issue.problem}
            </li>
          ))}
        </ul>
      )}

      {(report.unfound?.length ?? 0) > 0 && report.results.length > 0 && (
        <p className="text-xs text-[var(--text-muted)]">
          Not in any of these {report.results.length} results: {report.unfound!.join(", ")}. A page can show
          what its response lacks: one read through the browser is read as Wilkes's browser draws it.
        </p>
      )}

      {report.results.length > 0 && (
        <div className="overflow-x-auto">
          <table className="text-xs text-[var(--text-muted)] w-full">
            <thead>
              <tr className="text-left text-[var(--text-dim)]">
                <th className="pr-3 font-normal">id</th>
                <th className="pr-3 font-normal">title</th>
                <th className="pr-3 font-normal">year</th>
                <th className="pr-3 font-normal">doi</th>
              </tr>
            </thead>
            <tbody>
              {report.results.map((result) => (
                <tr key={result.id}>
                  <td className="pr-3 font-mono">{result.id}</td>
                  <td className="pr-3 text-[var(--text-main)]">{result.title}</td>
                  <td className="pr-3">{result.year ?? "—"}</td>
                  <td className="pr-3 font-mono">{result.doi ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {report.raw_response && (
        <details>
          <summary className="text-[10px] uppercase tracking-wider text-[var(--text-dim)] cursor-pointer">
            Raw response
          </summary>
          <pre className="mt-1.5 max-h-64 overflow-auto text-[10px] font-mono text-[var(--text-muted)] whitespace-pre-wrap break-all">
            {report.raw_response}
          </pre>
        </details>
      )}
    </div>
  );
}
