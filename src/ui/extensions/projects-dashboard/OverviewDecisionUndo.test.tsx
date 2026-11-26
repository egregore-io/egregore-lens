// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectDecisionsOwner } from "@/ports";
import { installLensRuntime } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { OverviewNeeds, useOverviewNeeds } from "./OverviewNeeds";
import { useProjectOpenDecisions } from "./useProjectOpenDecisions";

const official = vi.hoisted(() => vi.fn());
vi.mock("@/ui/extensions/host", async original => ({
  ...await original<object>(), listRegisteredProjectIntegrations: official,
}));
afterEach(cleanup);

function Panel(props: Parameters<typeof useOverviewNeeds>[0]) {
  return <OverviewNeeds needs={useOverviewNeeds(props)}/>;
}

it.each(["same project", "new project visit", "new writer"])("uses the current decision writer only within its original authority after a tab round trip (%s)", async change => {
  const raw = {
    id: "which", ref: "D-2", project_id: "p", track_id: null, title: "Choose a window", context: "", area: "",
    options: [{key: "A", label: "Tonight", description: ""}, {key: "B", label: "Tomorrow", description: ""}],
    recommended_key: "A", recommendation: "", state: "open", origin: "local_user",
    asked_by: {type: "user", id: "user", label: "User"}, answer: null, revision: 1,
    created_at: 1, updated_at: 1, decided_at: null,
  };
  let answered = false;
  const source = {
    subscribe: () => () => {}, refresh: vi.fn(),
    getSnapshot: (owner: ProjectDecisionsOwner) => ({
      owner, state: "current", decisions: answered ? [] : [raw], openTotal: answered ? 0 : 1, readAt: answered ? 2 : 1,
    }),
  };
  official.mockReturnValue([{extension: {id: "lens.action-board"}, integration: {
    id: "action-board", contract: "lens.project-action-board", version: 1, decisions: source,
  }}]);
  const answerDecision = vi.fn(async () => {
    answered = true;
    return {status: "ok", decision: {revision: 2}};
  });
  const reopenDecision = vi.fn(async () => ({status: "ok", decision: {revision: 3}}));
  const writer = {
    listDecisions: vi.fn(async () => ({decisions: [], counts: {open: 0, decided: 0, withdrawn: 0}, has_more: false})),
    answerDecision, reopenDecision, withdrawDecision: vi.fn(),
  };
  installLensRuntime(createTestRuntime({actionItems: writer as never}));
  function Tab({overview, projectId = "p"}: {overview: boolean; projectId?: string}) {
    const api = useProjectOpenDecisions({kind: "project", projectId}, overview);
    return overview ? <Panel projectId={projectId} decisions={api} actions={[]} detail={null} actionsUnavailable={false} discussionThreads={[]}/> : <div>Another tab</div>;
  }
  const page = render(<Tab overview/>);
  fireEvent.click(await screen.findByRole("button", {name: "D-2 Choose a window"}));
  await act(async () => { fireEvent.click(screen.getByRole("button", {name:/Tonight/})); });
  expect(answerDecision).toHaveBeenCalledOnce();
  page.rerender(<Tab overview={false} projectId={change === "new project visit" ? "other" : "p"} />);
  if (change === "new writer") installLensRuntime(createTestRuntime({actionItems: {...writer} as never}));
  page.rerender(<Tab overview/>);
  if (change === "same project") {
    await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Undo"})); });
    expect(reopenDecision).toHaveBeenCalledExactlyOnceWith("which", 2);
  } else {
    expect(screen.queryByRole("button", {name: "Undo"})).toBeNull();
    expect(reopenDecision).not.toHaveBeenCalled();
  }
});
