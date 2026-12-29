import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../../../../..");
const PRIMITIVE_FILES = new Set([
  "src/ui/design/primitives/controls/Input.tsx",
  "src/ui/design/primitives/controls/Textarea.tsx",
]);
const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "file",
  "range",
  "color",
  "number",
  "date",
  "datetime-local",
  "time",
  "month",
  "week",
  "hidden",
  "submit",
  "button",
  "reset",
  "password",
]);

/**
 * Legacy files allowed to keep raw controlled `<textarea value=...>` /
 * `<input value=...>` temporarily until migrated to `<Textarea bare>` /
 * `<Input bare>`. Adding a new raw controlled text field outside primitives
 * fails this test.
 */
const ALLOWED_LEGACY_FILES = new Set([
  // Read-only code display / copy boxes
  "plugins/lens.nexus/ui/OneTimeCode.tsx",
  // Pending migration to <Textarea bare> / <Input bare> in follow-up slices
  "plugins/lens.activity/ui/ChangeDetailView.tsx",
  "plugins/lens.nexus/ui/AgentAttachOverlay.tsx",
  "plugins/lens.nexus/ui/AgentBriefRail.tsx",
  "plugins/lens.nexus/ui/AgentPageDeco.tsx",
  "plugins/lens.nexus/ui/AgentsPageDeco.tsx",
  "plugins/lens.nexus/ui/ChatHeaderCard.tsx",
  "plugins/lens.nexus/ui/JobsPageDeco.tsx",
  "plugins/lens.nexus/ui/LoopsPage.tsx",
  "plugins/lens.nexus/ui/MachinesDevicesDeco.tsx",
  "plugins/lens.nexus/ui/NexusSettingsDeco.tsx",
  "plugins/lens.nexus/ui/ProjectNexusIntegration.tsx",
  "plugins/lens.nexus/ui/ProviderManagementDeco.tsx",
  "plugins/lens.nexus/ui/channelIntro.tsx",
  "plugins/lens.nexus/ui/components/AgentBriefView.tsx",
  "plugins/lens.nexus/ui/components/AgentSetupCard.tsx",
  "plugins/lens.nexus/ui/components/DetailPages.tsx",
  "plugins/lens.nexus/ui/components/FirstChatRoles.tsx",
  "plugins/lens.nexus/ui/components/FirstModel.tsx",
  "plugins/lens.nexus/ui/components/LaunchAgentForm.tsx",
  "plugins/lens.nexus/ui/components/NewAgentModal.tsx",
  "plugins/lens.nexus/ui/components/NewChannelModal.tsx",
  "plugins/lens.nexus/ui/components/PhoneAgentSwitcher.tsx",
  "plugins/lens.nexus/ui/components/ProgramInstall.tsx",
  "plugins/lens.nexus/ui/components/ProjectAgentLauncher.tsx",
  "plugins/lens.nexus/ui/components/RailSection.tsx",
  "plugins/lens.nexus/ui/components/SetupMenu.tsx",
  "plugins/lens.nexus/ui/components/StatusBanner.tsx",
  "plugins/lens.nexus/ui/components/agentShared.tsx",
  "plugins/lens.nexus/ui/components/profile/CatalogTab.tsx",
  "plugins/lens.nexus/ui/linking/InviteComputer.tsx",
  "plugins/lens.nexus/ui/linking/JoinComputer.tsx",
  "plugins/lens.nexus/ui/linking/PairPhone.tsx",
  "plugins/lens.nexus/ui/toolShelf/ShelfParts.tsx",
  "plugins/lens.slides/ui/SlideStage.tsx",
  "plugins/lens.slides/ui/SlidesEditor.tsx",
  "plugins/lens.video/ui/AudioTools.tsx",
  "plugins/lens.video/ui/Handoff.tsx",
  "plugins/lens.video/ui/Inspector.tsx",
  "plugins/lens.video/ui/Storyboard.tsx",
  "plugins/lens.video/ui/VideoEditor.tsx",
  "src/ui/extensions/action-board/ActionBoardAssociations.tsx",
  "src/ui/extensions/action-board/BoardBar.tsx",
  "src/ui/extensions/action-board/BoardLinkPicker.tsx",
  "src/ui/extensions/action-board/TicketBelongings.tsx",
  "src/ui/extensions/action-board/TicketHappened.tsx",
  "src/ui/extensions/action-board/TicketPage.tsx",
  "src/ui/extensions/action-board/jira/JiraConnections.tsx",
  "src/ui/extensions/project-wiki/ComponentProposal.tsx",
  "src/ui/extensions/project-wiki/Directory.tsx",
  "src/ui/extensions/project-wiki/DocumentContents.tsx",
  "src/ui/extensions/project-wiki/NerveDecoHome.tsx",
  "src/ui/extensions/project-wiki/ProjectPageComponentPalette.tsx",
  "src/ui/extensions/project-wiki/ProjectWikiSurface.tsx",
  "src/ui/extensions/projects-dashboard/DecisionAnswerCard.tsx",
  "src/ui/extensions/projects-dashboard/ProjectSettingsTeam.tsx",
  "src/ui/extensions/projects-dashboard/ProjectThemes.tsx",
  "src/ui/extensions/projects-dashboard/ProjectsHome.tsx",
  "src/ui/extensions/projects-dashboard/ProjectsRoomList.tsx",
  "src/ui/extensions/projects-dashboard/access/SmallChat.tsx",
  "src/ui/extensions/projects-dashboard/roles/LooseBundlePanel.tsx",
  "src/ui/extensions/projects-dashboard/roles/RoleJobs.tsx",
  "src/ui/extensions/projects-dashboard/roles/RoleParts.tsx",
  "src/ui/extensions/projects-dashboard/roles/RolesView.tsx",
  "src/ui/extensions/projects-dashboard/team/ProjectTeam.tsx",
  "src/ui/extensions/projects-dashboard/usage/CliProxyPage.tsx",
  "src/ui/features/app-pages/settings/CommentsSettingsPage.tsx",
  "src/ui/features/browser/AddressField.tsx",
  "src/ui/features/comments/CommentRecipientPicker.tsx",
  "src/ui/features/explorer/FileOutlineRail.tsx",
  "src/ui/features/explorer/PdfFileViewer.tsx",
  "src/ui/features/explorer/list/FileBar.tsx",
  "src/ui/features/explorer/list/FileNameField.tsx",
  "src/ui/features/explorer/pdf/PdfInlineAskPopover.tsx",
  "src/ui/features/explorer/pdf/PdfPageSheet.tsx",
  "src/ui/features/explorer/pdf/PdfSignDrawer.tsx",
  "src/ui/features/explorer/review/TextRunEditor.tsx",
  "src/ui/features/explorer/table/TableView.tsx",
  "src/ui/features/left-rail/PagesDrawer.tsx",
  "src/ui/features/left-rail/WorkspaceHalf.tsx",
  "src/ui/features/mockups/designRun/ApproveTicketField.tsx",
  "src/ui/features/mockups/elementEdit/EditBars.tsx",
  "src/ui/features/mockups/elementEdit/EditInspector.tsx",
  "src/ui/features/references/chips/AgentPeekCard.tsx",
  "src/ui/features/references/chips/PeekDiscussion.tsx",
  "src/ui/features/references/chips/QuestionPeek.tsx",
  "src/ui/workbench/listPane/PaneList.tsx",
]);

function walkTsx(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkTsx(full, out);
    else if (name.endsWith(".tsx") && !name.includes(".test.")) out.push(full);
  }
  return out;
}

function findRawControlledTextFields(): Map<string, number> {
  const hits = new Map<string, number>();
  for (const root of [join(ROOT, "src"), join(ROOT, "plugins")]) {
    for (const full of walkTsx(root)) {
      const rel = relative(ROOT, full).replace(/\\/g, "/");
      if (PRIMITIVE_FILES.has(rel)) continue;
      const src = readFileSync(full, "utf8");
      let count = 0;
      for (const match of src.matchAll(/<(textarea|input)\b[^>]*>/gs)) {
        const tag = match[1];
        const body = match[0];
        if (!/\bvalue\s*=/.test(body)) continue;
        if (tag === "input") {
          const typeMatch = body.match(/\btype\s*=\s*(?:["']([^"']+)["']|\{([^}]+)\})/);
          const t = typeMatch ? (typeMatch[1] ?? typeMatch[2] ?? "").trim().toLowerCase() : "text";
          if (NON_TEXT_INPUT_TYPES.has(t)) continue;
        }
        count += 1;
      }
      if (count > 0) hits.set(rel, count);
    }
  }
  return hits;
}

describe("noRawControlledTextFields guard", () => {
  it("prevents new raw controlled <textarea>/<input value=...> outside shared primitives", () => {
    const found = findRawControlledTextFields();
    const unexpected = [...found.entries()].filter(([rel]) => !ALLOWED_LEGACY_FILES.has(rel));
    // Report clearly if any new raw controlled text field was added outside the primitives.
    expect(unexpected).toEqual([]);
  });
});
