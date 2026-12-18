// <Decision id="D-112" /> on a Nerve Center page (iteration 6, lane A5, C-072 to C-074).
// The card is the Decisions tab's own (DecisionAnswerCard through DecisionRecordCard): the
// same record, answered through useProjectOpenDecisions' revision-checked writer, so the
// tab, its open count and every D-112 chip follow the answer made here.
import "../components.css";
import "./documentDecision.css";
import type { PageComponentRenderProps } from "../pageComponents/registry";
import { DecisionRecordCard } from "../../projects-dashboard/ProjectNeedsYouPanel";

const DECISION_REF = /^D-[1-9][0-9]*$/;

export function DecisionBlock({ node, projectId }: PageComponentRenderProps) {
  const ref = node.props.id?.trim() ?? "";
  if (!DECISION_REF.test(ref)) {
    return (
      <p className="lens-page-decision-problem" role="alert">
        {ref ? `"${ref}" is not a decision id. Write it like D-112.` : "This Decision tag names no decision. Add an id, like D-112."}
      </p>
    );
  }
  return (
    <div className="lens-page-decision">
      <DecisionRecordCard decisionRef={ref} projectId={projectId || null} />
    </div>
  );
}
