import { surveyAdminApi } from "../../../api/surveyAdmin";
import { Btn } from "../ui";
import { Gate, useGuarded } from "./shared";

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "-");

/**
 * Admin screen (#/survey-responses): how many responses each registered survey has received, by channel. Counts only: no answers, no option
 * tallies, no age, gender or area. Those are published as figures after a survey closes (see the public figures page). The server allows the admin role only.
 */
export default function SurveyResponsesAdmin() {
  const q = useGuarded(() => surveyAdminApi.responses());
  const rows = q.data?.surveys ?? [];
  const total = rows.reduce((n, s) => n + s.responses.total, 0);
  return (
    <section data-testid="survey-responses-admin" aria-labelledby="sra-h" className="space-y-3">
      <div>
        <h3 id="sra-h" className="text-lg font-bold">Survey responses</h3>
        <p className="text-sm">How many people have answered each survey. This screen shows counts only. Answers and breakdowns are published as figures after a survey closes.</p>
      </div>
      <Gate state={q.state} onRetry={q.reload}>
        <p className="text-sm font-bold" data-testid="sra-total">{rows.length} surveys, {total} responses in all</p>
        <div className="overflow-x-auto" tabIndex={0}>
          <table className="w-full text-sm border border-black" data-testid="sra-table">
            <caption className="sr-only">Responses received by survey</caption>
            <thead><tr className="text-left bg-white">
              <th scope="col" className="p-2 border border-black">Survey</th><th scope="col" className="p-2 border border-black">Status</th>
              <th scope="col" className="p-2 border border-black">Window</th><th scope="col" className="p-2 border border-black text-right">App or web</th>
              <th scope="col" className="p-2 border border-black text-right">Assisted</th><th scope="col" className="p-2 border border-black text-right">Total</th>
              <th scope="col" className="p-2 border border-black">Figures</th>
            </tr></thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id} data-testid="sra-row" data-survey-id={s.id} data-status={s.status}>
                  <th scope="row" className="p-2 border border-black text-left font-bold">{s.title_en}<span className="block font-normal text-xs">{s.scope_state} · {s.creator_org_kind}</span></th>
                  <td className="p-2 border border-black">{s.status.replace("_", " ")}</td>
                  <td className="p-2 border border-black">{when(s.opens_at)}<span className="block text-xs">to {when(s.closes_at)}</span></td>
                  <td className="p-2 border border-black text-right" data-testid="sra-app">{s.responses.app}</td>
                  <td className="p-2 border border-black text-right" data-testid="sra-assisted">{s.responses.assisted}</td>
                  <td className="p-2 border border-black text-right font-bold" data-testid="sra-count">{s.responses.total}</td>
                  <td className="p-2 border border-black"><a className="underline font-bold inline-flex items-center min-h-[44px]" href={`#/surveys/${s.id}/figures`}>Open figures</a></td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={7} className="p-2 border border-black" data-testid="sra-empty">No survey has been registered yet.</td></tr>}
            </tbody>
          </table>
        </div>
        <Btn secondary data-testid="sra-refresh" onClick={q.reload}>Refresh</Btn>
      </Gate>
    </section>
  );
}
