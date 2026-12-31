"""Projects domain command service."""
from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, ConfigDict

from lens.schemas.projects import TicketWorkLinkArgs, TicketDoneCheckArgs, TicketReviewArgs, TicketNudgeArgs
from lens.runtime.command import CommandService, register_command


class _RolePolicyArgs(BaseModel):
    model_config = ConfigDict(extra="allow")
from lens.domains.projects.project_roles import (
    GlobalRoleDefaultsDocument,
    GlobalRoleDefaultsReadArgs,
    GlobalRoleDefaultsSaveArgs,
    ProjectRolesDocument,
    ProjectRolesImportLegacyArgs,
    ProjectRolesReadArgs,
    ProjectRolesSaveArgs,
)
from lens.domains.projects.team_roles import (
    TeamRoleResetArgs,
    TeamRolesDocument,
    TeamRolesReadArgs,
    TeamRolesSaveArgs,
    TeamRoleToggleArgs,
)
from lens.domains.projects.mockups import (
    ProjectMockupsNewArgs,
    ProjectMockupsNewResult,
    ProjectMockupsPathArgs,
    ProjectMockupsPathResult,
)
from lens.domains.projects.role_skills import (
    ProjectSkillFile,
    ProjectSkillFileArgs,
    ProjectSkillFileSaveArgs,
    ProjectSkillFileVersionArgs,
    ProjectSkillFileVersionBody,
    TeamRulesFile,
    TeamRulesFileArgs,
    TeamRulesFileSaveArgs,
)
from lens.schemas import (
    ActionBoardChangesSinceArgs,
    ActionBoardChangesSinceResult,
    ActionDecision,
    ActionDecisionAnswerArgs,
    ActionDecisionCreateArgs,
    ActionDecisionMetadataUpdateArgs,
    DecisionOutcome, DecisionOutcomePrepareArgs, DecisionOutcomeReceiptArgs,
    ActionDecisionEventsListArgs,
    ActionDecisionEventsListResult,
    ActionDecisionReopenArgs,
    ActionDecisionGetArgs,
    ActionDecisionsGetArgs,
    ActionDecisionsGetResult,
    ActionDecisionsListArgs,
    ActionDecisionsListResult,
    ActionDecisionWithdrawArgs,
    ActionDecisionWriteResult,
    ActionColumnCreateArgs,
    ActionColumnDeleteArgs,
    ActionColumnFallbackArgs,
    ActionColumnsListArgs,
    ActionColumnsReorderArgs,
    ActionColumnsResult,
    ActionColumnUpdateArgs,
    ActionDedupeSweepArgs,
    ActionDedupeSweepResult,
    ActionDedupeSweepSchedule,
    ActionDedupeSweepScheduleSetArgs,
    ActionItem,
    ActionItemArchiveArgs,
    ActionItemAssociationsListArgs,
    ActionItemCheckDuplicatesArgs,
    ActionItemCheckDuplicatesResult,
    ActionItemRestoreArgs,
    ActionItemsArchivedListArgs,
    ActionItemsSearchArgs,
    ActionItemsSearchRebuildArgs,
    ActionItemsSearchRebuildResult,
    ActionItemsSearchResult,
    ActionItemAssociationsResult,
    ActionItemCreateArgs,
    ActionItemDeleteArgs,
    ActionItemsGroupIntoStoryArgs,
    ActionItemsGroupIntoStoryResult,
    ActionItemDocument,
    ActionItemDocumentAddArgs,
    ActionItemDocumentImageResult,
    ActionItemDocumentReadImageArgs,
    ActionItemDocumentRemoveArgs,
    ActionItemLink,
    ActionItemLinkAddArgs,
    ActionItemLinkRemoveArgs,
    ActionItemLinkUpdateArgs,
    ActionItemLabelArgs,
    ActionItemUpdate,
    ActionItemNotesMatchingArgs,
    ActionItemNotesResult,
    ActionItemUpdateAddArgs,
    ActionItemUpdateArgs,
    ActionItemUpdatesListArgs,
    ActionItemUpdatesListResult,
    ActionItemsListResult,
    ActionTrack,
    ActionTrackCreateArgs,
    ActionTrackDeleteArgs,
    ActionTrackDeleteResult,
    ActionTracksListArgs,
    ActionTracksListResult,
    ActionTracksReorderArgs,
    ActionTrackUpdateArgs,
    AddProjectResourceArgs,
    LinkProjectFolderArgs,
    LinkProjectFolderResult,
    AddProjectRuntimeLinkArgs,
    AddScopedProjectRuntimeLinkArgs,
    CreateProjectArgs,
    GetProjectArgs,
    NeedsYouListArgs,
    NeedsYouListResult,
    ProjectsNeedsBadgeCountArgs,
    ProjectsNeedsBadgeCountResult,
    NeedsYouPushSubscribeArgs,
    NeedsYouPushSubscribeResult,
    NeedsYouPushUnsubscribeArgs,
    NeedsYouPushUnsubscribeResult,
    NeedsYouPushVapidKeyArgs,
    NeedsYouPushVapidKeyResult,
    NeedsYouRequestArgs,
    NeedsYouRequestResult,
    NeedsYouResolveArgs,
    NeedsYouResolveResult,
    Project,
    ProjectActivityListArgs,
    ProjectActivityListResult,
    ProjectDashboardLayoutArgs,
    ProjectDashboardLayoutResult,
    ProjectDashboardLayoutWriteArgs,
    ProjectDetail,
    ProjectDecisionBacklinksArgs,
    ProjectDecisionBacklinksResult,
    ProjectDoc,
    ProjectDocsSearchArgs,
    ProjectDocsSearchResult,
    ProjectPageHistoryArgs,
    ProjectPageHistoryResult,
    ProjectPageDiffArgs,
    ProjectPageDiffResult,
    ProjectKnowledgeArgs,
    ProjectKnowledgeReviewArgs,
    ProjectKnowledgeResult,
    ProjectPageCoverageArgs,
    ProjectPageCoverageResult,
    ProjectStatisticsArgs,
    ProjectStatisticsResult,
    ProjectPageInventoryArgs,
    ProjectPageInventoryResult,
    ProjectPageEnrollArgs,
    ProjectPageEnrollResult,
    ProjectPageCaptureOutcome,
    ProjectPageCapturePendingResult,
    ProjectPageFinishPartialArgs,
    ProjectPageStateResult,
    ProjectGitStatusResult,
    ProjectPageCreateArgs,
    ProjectPageCreateResult,
    ProjectPageMarkReadArgs,
    ProjectPageMarkReadResult,
    ProjectPageReadsArgs,
    ProjectPageReadsResult,
    ProjectPageApproveArgs,
    ProjectPageReviewArgs,
    ProjectPageReviewResult,
    ProjectPageTemplateReviewArgs,
    ProjectPageTemplatesArgs,
    ProjectPageTemplatesResult,
    ProjectSectionAddArgs,
    ProjectSectionsArgs,
    ProjectSectionsResult,
    ProjectSectionUpdateArgs,
    ProjectDocIndexArgs,
    ProjectDocIndexResult,
    ProjectDocPromoteArgs,
    ProjectDocReadArgs,
    ProjectDocRenameArgs,
    ProjectDocWriteArgs,
    ProjectDocsListArgs,
    ProjectDocsListResult,
    ProjectGitChangesArgs,
    ProjectGitChangesResult,
    ProjectAssetData,
    ProjectListResult,
    ReadProjectAssetArgs,
    SaveProjectAssetArgs,
    SaveProjectAssetResult,
    ClearProjectAssetArgs,
    ProjectSetupSuggestions,
    ProjectsCliContext,
    ProjectManagerChangeArgs,
    ProjectManagerGetArgs,
    ProjectManagerSelectArgs,
    ProjectManagerState,
    ProjectManagerWriteResult,
    ProjectPlanCommentAddArgs,
    ProjectPlanCommentReplyArgs,
    ProjectPlanCommentResolveArgs,
    ProjectConciergeSessionArgs,
    ProjectPlanCommentsGetArgs,
    ProjectPlanCommentsResult,
    ProjectResolveCommitsArgs,
    ProjectCommitsResult,
    ProjectReadCommitArgs,
    ProjectCommitPreview,
    ProjectResolveSymbolsArgs,
    ProjectSymbolsResult,
    ProjectRepoBranchesArgs,
    ProjectRepoBranchesResult,
    ProjectRuntimeLinkReceipt,
    RelinkProjectRuntimeLinkArgs,
    RelinkProjectRuntimeLinkResult,
    ProjectStatusDigestArgs,
    ProjectStatusDigestResult,
    SessionMeta,
    ProjectWorkspaceArgs,
    ProjectWorkspaceOwnerResult,
    ProjectWorkspaceOwnerSetArgs,
    ProjectWorkspaceResult,
    RefLookupArgs,
    RefLookupResult,
    RemoveProjectResourceArgs,
    RemoveProjectRuntimeLinkArgs,
    RemoveScopedProjectRuntimeLinkArgs,
    SetSessionProjectArgs,
    UpdateProjectArgs,
    UpdateProjectResourceArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


class ProjectsService(CommandService):
    name = "projects"

    @register_command
    async def cli_context(self, app_handle: "AppHandle") -> ProjectsCliContext:
        """wire: projects.cli_context"""
        from lens.domains.comments.authority import profile_binding
        return ProjectsCliContext(profile_binding=profile_binding())

    @register_command
    async def project_docs_list(self, body: ProjectDocsListArgs, app_handle: "AppHandle") -> ProjectDocsListResult:
        """wire: projects.project_docs_list"""
        from lens.domains.projects.docs import project_docs_list_impl
        return await project_docs_list_impl(body, app_handle)

    @register_command
    async def project_doc_read(self, body: ProjectDocReadArgs, app_handle: "AppHandle") -> ProjectDoc:
        """wire: projects.project_doc_read"""
        from lens.domains.projects.docs import project_doc_read_impl
        return await project_doc_read_impl(body, app_handle)

    @register_command
    async def project_doc_write(self, body: ProjectDocWriteArgs, app_handle: "AppHandle") -> ProjectDoc:
        """wire: projects.project_doc_write"""
        from lens.domains.projects.docs import project_doc_write_impl
        return await project_doc_write_impl(body, app_handle)

    @register_command
    async def project_doc_rename(self, body: ProjectDocRenameArgs, app_handle: "AppHandle") -> ProjectDoc:
        """wire: projects.project_doc_rename"""
        from lens.domains.projects.docs import project_doc_rename_impl
        return await project_doc_rename_impl(body, app_handle)

    @register_command
    async def project_doc_promote(self, body: ProjectDocPromoteArgs, app_handle: "AppHandle") -> ProjectDoc:
        """wire: projects.project_doc_promote"""
        from lens.domains.projects.docs import project_doc_promote_impl
        return await project_doc_promote_impl(body, app_handle)

    @register_command
    async def project_doc_index(self, body: ProjectDocIndexArgs, app_handle: "AppHandle") -> ProjectDocIndexResult:
        """wire: projects.project_doc_index"""
        from lens.domains.projects.docs import project_doc_index_impl
        return await project_doc_index_impl(body, app_handle)

    # Iteration 6: Nerve Center search, sections, templates, create,
    # read receipts and decision backlinks.
    @register_command
    async def project_docs_search(self, body: ProjectDocsSearchArgs, app_handle: "AppHandle") -> ProjectDocsSearchResult:
        """wire: projects.project_docs_search"""
        from lens.domains.projects.docs import project_docs_search_impl
        return await project_docs_search_impl(body, app_handle)

    @register_command
    async def project_decision_backlinks(
        self, body: ProjectDecisionBacklinksArgs, app_handle: "AppHandle"
    ) -> ProjectDecisionBacklinksResult:
        """wire: projects.project_decision_backlinks"""
        from lens.domains.projects.docs import project_decision_backlinks_impl
        return await project_decision_backlinks_impl(body, app_handle)

    @register_command
    async def project_sections_read(self, body: ProjectSectionsArgs, app_handle: "AppHandle") -> ProjectSectionsResult:
        """wire: projects.project_sections_read"""
        from lens.domains.projects.page_templates import project_sections_read_impl
        return await project_sections_read_impl(body, app_handle)

    @register_command
    async def project_section_add(self, body: ProjectSectionAddArgs, app_handle: "AppHandle") -> ProjectSectionsResult:
        """wire: projects.project_section_add"""
        from lens.domains.projects.page_templates import project_section_add_impl
        return await project_section_add_impl(body, app_handle)

    @register_command
    async def project_section_update(
        self, body: ProjectSectionUpdateArgs, app_handle: "AppHandle"
    ) -> ProjectSectionsResult:
        """wire: projects.project_section_update"""
        from lens.domains.projects.page_templates import project_section_update_impl
        return await project_section_update_impl(body, app_handle)

    @register_command
    async def project_page_history(self, body: ProjectPageHistoryArgs, app_handle: "AppHandle") -> ProjectPageHistoryResult:
        """wire: projects.project_page_history"""
        from lens.domains.projects.page_history import project_page_history
        return await asyncio.to_thread(project_page_history, body)

    @register_command
    async def project_page_diff(self, body: ProjectPageDiffArgs, app_handle: "AppHandle") -> ProjectPageDiffResult:
        """wire: projects.project_page_diff"""
        from lens.domains.projects.page_history import project_page_diff
        return await asyncio.to_thread(project_page_diff, body)

    @register_command
    async def project_knowledge(
        self, body: ProjectKnowledgeArgs, app_handle: "AppHandle"
    ) -> ProjectKnowledgeResult:
        """wire: projects.project_knowledge"""
        from lens.domains.projects.knowledge import read_knowledge
        return await asyncio.to_thread(read_knowledge, body, app_handle)

    @register_command
    async def project_knowledge_review(
        self, body: ProjectKnowledgeReviewArgs, app_handle: "AppHandle"
    ) -> ProjectKnowledgeResult:
        """wire: projects.project_knowledge_review"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.knowledge import review_knowledge
        result = await asyncio.to_thread(review_knowledge, body, app_handle)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "knowledge_review": True})
        return result

    @register_command
    async def project_page_coverage(
        self, body: ProjectPageCoverageArgs, app_handle: "AppHandle",
    ) -> ProjectPageCoverageResult:
        """wire: projects.project_page_coverage"""
        from lens.domains.projects.page_coverage import read_coverage
        return await asyncio.to_thread(read_coverage, body)

    @register_command
    async def project_statistics(self, body: ProjectStatisticsArgs, app_handle: "AppHandle") -> ProjectStatisticsResult:
        """wire: projects.project_statistics"""
        from lens.domains.projects.statistics import project_statistics
        snapshot = await asyncio.to_thread(project_statistics, body.project_id, body.days, body.timezone)
        return ProjectStatisticsResult.model_validate(snapshot)

    @register_command
    async def project_page_inventory(self, body: ProjectPageInventoryArgs, app_handle: "AppHandle") -> ProjectPageInventoryResult:
        """wire: projects.project_page_inventory"""
        from lens.domains.projects.page_history import project_page_inventory
        return await asyncio.to_thread(project_page_inventory, body)

    @register_command
    async def project_page_enroll(self, body: ProjectPageEnrollArgs, app_handle: "AppHandle") -> ProjectPageEnrollResult:
        """wire: projects.project_page_enroll"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.page_history import project_page_enroll
        result = await asyncio.to_thread(project_page_enroll, body)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "enrolled": True})
        return result

    @register_command
    async def project_page_state(self, body: ProjectPageInventoryArgs, app_handle: "AppHandle") -> ProjectPageStateResult:
        """wire: projects.project_page_state"""
        from lens.domains.projects.page_history import project_page_state
        return await asyncio.to_thread(project_page_state, body)

    @register_command
    async def project_git_status(self, body: ProjectPageInventoryArgs, app_handle: "AppHandle") -> ProjectGitStatusResult:
        """wire: projects.project_git_status"""
        from lens.domains.projects.page_history import project_git_status
        return await asyncio.to_thread(project_git_status, body)

    @register_command
    async def project_page_capture_pending(
        self, body: ProjectPageInventoryArgs, app_handle: "AppHandle"
    ) -> ProjectPageCapturePendingResult:
        """wire: projects.project_page_capture_pending"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.page_history import project_page_capture_pending
        result = await asyncio.to_thread(project_page_capture_pending, body)
        recorded = next((o.commit for o in reversed(result.outcomes) if o.state == "recorded" and o.commit), None)
        if recorded:
            emit_change(app_handle, "projects_changed", {"id": body.project_id, "commit": recorded})
        return result

    @register_command
    async def project_page_finish_partial(
        self, body: ProjectPageFinishPartialArgs, app_handle: "AppHandle"
    ) -> ProjectPageCaptureOutcome:
        """wire: projects.project_page_finish_partial"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.page_history import project_page_finish_partial
        result = await asyncio.to_thread(project_page_finish_partial, body)
        if result.state == "recorded" and result.commit:
            emit_change(app_handle, "projects_changed", {"id": body.project_id, "commit": result.commit})
        return result

    @register_command
    async def project_page_observe(
        self, body: ProjectPageInventoryArgs, app_handle: "AppHandle"
    ) -> ProjectPageCapturePendingResult:
        """wire: projects.project_page_observe"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.page_history import project_page_observe
        result = await asyncio.to_thread(project_page_observe, body)
        recorded = next((o.commit for o in reversed(result.outcomes) if o.state == "recorded" and o.commit), None)
        if recorded:
            emit_change(app_handle, "projects_changed", {"id": body.project_id, "commit": recorded})
        return result

    @register_command
    async def project_page_review(
        self, body: ProjectPageReviewArgs, app_handle: "AppHandle"
    ) -> ProjectPageReviewResult:
        """wire: projects.project_page_review"""
        from lens.domains.projects.page_review import read_review
        return await asyncio.to_thread(read_review, body)

    @register_command
    async def project_page_approve(
        self, body: ProjectPageApproveArgs, app_handle: "AppHandle"
    ) -> ProjectPageReviewResult:
        """wire: projects.project_page_approve"""
        from lens.domains.projects.page_review import approve
        return await approve(body, app_handle)

    @register_command
    async def project_page_template_review(
        self, body: ProjectPageTemplateReviewArgs, app_handle: "AppHandle"
    ) -> ProjectPageTemplatesResult:
        """wire: projects.project_page_template_review"""
        from lens.domains.projects.page_templates import project_page_template_review_impl
        return await project_page_template_review_impl(body, app_handle)

    @register_command
    async def project_page_templates(
        self, body: ProjectPageTemplatesArgs, app_handle: "AppHandle"
    ) -> ProjectPageTemplatesResult:
        """wire: projects.project_page_templates"""
        from lens.domains.projects.page_templates import project_page_templates_impl
        return await project_page_templates_impl(body, app_handle)

    @register_command
    async def project_page_create(self, body: ProjectPageCreateArgs, app_handle: "AppHandle") -> ProjectPageCreateResult:
        """wire: projects.project_page_create"""
        from lens.domains.projects.page_templates import project_page_create_impl
        return await project_page_create_impl(body, app_handle)

    @register_command
    async def project_page_reads(self, body: ProjectPageReadsArgs, app_handle: "AppHandle") -> ProjectPageReadsResult:
        """wire: projects.project_page_reads"""
        from lens.domains.projects.page_reads import project_page_reads_impl
        return await project_page_reads_impl(body, app_handle)

    @register_command
    async def project_page_mark_read(
        self, body: ProjectPageMarkReadArgs, app_handle: "AppHandle"
    ) -> ProjectPageMarkReadResult:
        """wire: projects.project_page_mark_read"""
        from lens.domains.projects.page_reads import project_page_mark_read_impl
        return await project_page_mark_read_impl(body, app_handle)

    @register_command
    async def project_dashboard_layout_read(self, body: ProjectDashboardLayoutArgs, app_handle: "AppHandle") -> ProjectDashboardLayoutResult:
        """wire: projects.project_dashboard_layout_read"""
        from lens.domains.projects.dashboards import dashboard_layout_read_impl
        return await dashboard_layout_read_impl(body, app_handle)

    @register_command
    async def project_dashboard_layout_write(self, body: ProjectDashboardLayoutWriteArgs, app_handle: "AppHandle") -> ProjectDashboardLayoutResult:
        """wire: projects.project_dashboard_layout_write"""
        from lens.domains.projects.dashboards import dashboard_layout_write_impl
        return await dashboard_layout_write_impl(body, app_handle)

    @register_command
    async def team_rules_file_read(self, body: TeamRulesFileArgs, app_handle: "AppHandle") -> TeamRulesFile:
        """wire: projects.team_rules_file_read"""
        from lens.domains.projects.role_skills import team_rules_file_read_impl
        return await team_rules_file_read_impl(body, app_handle)

    @register_command
    async def team_rules_file_save(self, body: TeamRulesFileSaveArgs, app_handle: "AppHandle") -> TeamRulesFile:
        """wire: projects.team_rules_file_save"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.role_skills import team_rules_file_save_impl
        result = await team_rules_file_save_impl(body, app_handle)
        emit_change(app_handle, "projects_changed", {"team_rules_saved": True})
        return result

    @register_command
    async def team_brief_file_read(self, body: TeamRulesFileArgs, app_handle: "AppHandle") -> TeamRulesFile:
        """wire: projects.team_brief_file_read"""
        from lens.domains.projects.role_skills import team_brief_file_read_impl
        return await team_brief_file_read_impl(body, app_handle)

    @register_command
    async def team_brief_file_save(self, body: TeamRulesFileSaveArgs, app_handle: "AppHandle") -> TeamRulesFile:
        """wire: projects.team_brief_file_save"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.role_skills import team_brief_file_save_impl
        result = await team_brief_file_save_impl(body, app_handle)
        emit_change(app_handle, "projects_changed", {"team_brief_saved": True})
        return result

    @register_command
    async def project_skill_file_read(self, body: ProjectSkillFileArgs, app_handle: "AppHandle") -> ProjectSkillFile:
        """wire: projects.project_skill_file_read"""
        from lens.domains.projects.role_skills import project_skill_file_read_impl
        return await project_skill_file_read_impl(body, app_handle)

    @register_command
    async def project_skill_file_version(self, body: ProjectSkillFileVersionArgs, app_handle: "AppHandle") -> ProjectSkillFileVersionBody:
        """wire: projects.project_skill_file_version"""
        from lens.domains.projects.role_skills import project_skill_file_version_impl
        return await project_skill_file_version_impl(body, app_handle)

    @register_command
    async def project_skill_file_save(self, body: ProjectSkillFileSaveArgs, app_handle: "AppHandle") -> ProjectSkillFile:
        """wire: projects.project_skill_file_save"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.role_skills import project_skill_file_save_impl
        result = await project_skill_file_save_impl(body, app_handle)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "skill_saved": True})
        return result

    @register_command
    async def global_role_defaults_read(
        self, body: GlobalRoleDefaultsReadArgs, app_handle: "AppHandle"
    ) -> GlobalRoleDefaultsDocument:
        """wire: projects.global_role_defaults_read"""
        from lens.domains.projects.project_roles import global_role_defaults_read_impl
        return await global_role_defaults_read_impl(body, app_handle)

    @register_command
    async def global_role_defaults_save(
        self, body: GlobalRoleDefaultsSaveArgs, app_handle: "AppHandle"
    ) -> GlobalRoleDefaultsDocument:
        """wire: projects.global_role_defaults_save"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.project_roles import global_role_defaults_save_impl
        result = await global_role_defaults_save_impl(body, app_handle)
        emit_change(app_handle, "projects_changed", {"global_role_defaults_saved": True})
        return result

    @register_command
    async def project_roles_read(
        self, body: ProjectRolesReadArgs, app_handle: "AppHandle"
    ) -> ProjectRolesDocument:
        """wire: projects.project_roles_read"""
        from lens.domains.projects.project_roles import project_roles_read_impl
        return await project_roles_read_impl(body, app_handle)

    @register_command
    async def project_roles_save(
        self, body: ProjectRolesSaveArgs, app_handle: "AppHandle"
    ) -> ProjectRolesDocument:
        """wire: projects.project_roles_save"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.project_roles import project_roles_save_impl
        result = await project_roles_save_impl(body, app_handle)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "roles_saved": True})
        return result

    @register_command
    async def project_roles_import_legacy(
        self, body: ProjectRolesImportLegacyArgs, app_handle: "AppHandle"
    ) -> ProjectRolesDocument:
        """wire: projects.project_roles_import_legacy"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.project_roles import project_roles_import_legacy_impl
        result = await project_roles_import_legacy_impl(body, app_handle)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "roles_imported": True})
        return result

    @register_command
    async def team_roles_read(
        self, body: TeamRolesReadArgs, app_handle: "AppHandle"
    ) -> TeamRolesDocument:
        """wire: projects.team_roles_read"""
        del app_handle
        from lens.domains.projects.team_roles import read_team_roles
        return await asyncio.to_thread(read_team_roles, body.project_id)

    @register_command
    async def team_roles_save(
        self, body: TeamRolesSaveArgs, app_handle: "AppHandle"
    ) -> TeamRolesDocument:
        """wire: projects.team_roles_save"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.team_roles import save_team_roles
        result = await asyncio.to_thread(save_team_roles, body)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "team_roles_saved": True})
        return result

    @register_command
    async def team_role_reset(
        self, body: TeamRoleResetArgs, app_handle: "AppHandle"
    ) -> TeamRolesDocument:
        """wire: projects.team_role_reset"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.team_roles import reset_team_role_to_library
        result = await asyncio.to_thread(reset_team_role_to_library, body)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "team_roles_saved": True})
        return result

    @register_command
    async def team_role_take_out(
        self, body: TeamRoleToggleArgs, app_handle: "AppHandle"
    ) -> TeamRolesDocument:
        """wire: projects.team_role_take_out"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.team_roles import take_out_team_role
        result = await asyncio.to_thread(take_out_team_role, body)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "team_roles_saved": True})
        return result

    @register_command
    async def team_role_put_back(
        self, body: TeamRoleToggleArgs, app_handle: "AppHandle"
    ) -> TeamRolesDocument:
        """wire: projects.team_role_put_back"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.team_roles import put_back_team_role
        result = await asyncio.to_thread(put_back_team_role, body)
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "team_roles_saved": True})
        return result

    @register_command
    async def project_git_changes(self, body: ProjectGitChangesArgs, app_handle: "AppHandle") -> ProjectGitChangesResult:
        """wire: projects.project_git_changes"""
        from lens.domains.projects.git import project_git_changes_impl
        return await project_git_changes_impl(body, app_handle)

    @register_command
    async def plan_comments_get(self, body: ProjectPlanCommentsGetArgs, app_handle: "AppHandle") -> ProjectPlanCommentsResult:
        """wire: projects.plan_comments_get"""
        from lens.domains.projects.plan_comments import plan_comments_get_impl
        return await plan_comments_get_impl(body, app_handle)

    @register_command
    async def plan_comments_add(self, body: ProjectPlanCommentAddArgs, app_handle: "AppHandle") -> ProjectPlanCommentsResult:
        """wire: projects.plan_comments_add"""
        from lens.domains.projects.plan_comments import plan_comments_add_impl
        return await plan_comments_add_impl(body, app_handle)

    @register_command
    async def plan_comments_reply(self, body: ProjectPlanCommentReplyArgs, app_handle: "AppHandle") -> ProjectPlanCommentsResult:
        """wire: projects.plan_comments_reply"""
        from lens.domains.projects.plan_comments import plan_comments_reply_impl
        return await plan_comments_reply_impl(body, app_handle)

    @register_command
    async def plan_comments_resolve(self, body: ProjectPlanCommentResolveArgs, app_handle: "AppHandle") -> ProjectPlanCommentsResult:
        """wire: projects.plan_comments_resolve"""
        from lens.domains.projects.plan_comments import plan_comments_resolve_impl
        return await plan_comments_resolve_impl(body, app_handle)

    @register_command
    async def project_mockups_path(self, body: ProjectMockupsPathArgs, app_handle: "AppHandle") -> ProjectMockupsPathResult:
        """wire: projects.project_mockups_path"""
        from lens.domains.projects.mockups import project_mockups_path_impl
        return await project_mockups_path_impl(body, app_handle)

    @register_command
    async def project_mockups_new(self, body: ProjectMockupsNewArgs, app_handle: "AppHandle") -> ProjectMockupsNewResult:
        """wire: projects.project_mockups_new"""
        from lens.domains.projects.mockups import project_mockups_new_impl
        return await project_mockups_new_impl(body, app_handle)

    @register_command
    async def open_project_workspace(self, body: ProjectWorkspaceArgs, app_handle: "AppHandle") -> ProjectWorkspaceResult:
        """wire: projects.open_project_workspace"""
        from lens.domains.projects.workspace import open_project_workspace_impl
        return await open_project_workspace_impl(body, app_handle)

    @register_command
    async def project_status_digest(self, body: ProjectStatusDigestArgs, app_handle: "AppHandle") -> ProjectStatusDigestResult:
        """wire: projects.project_status_digest"""
        from lens.domains.projects.concierge import project_status_digest_impl
        return await project_status_digest_impl(body, app_handle)

    @register_command
    async def ensure_project_concierge_session(self, body: ProjectConciergeSessionArgs, app_handle: "AppHandle") -> SessionMeta:
        """wire: projects.ensure_project_concierge_session"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.concierge import ensure_project_concierge_session_impl
        result = await ensure_project_concierge_session_impl(body, app_handle)
        emit_change(app_handle, "sessions_changed", {"id": result.id, "concierge": True})
        emit_change(app_handle, "projects_changed", {"id": body.project_id, "concierge_session_id": result.id})
        return result

    # ------------------------------------------------------------------
    # Project CRUD
    # ------------------------------------------------------------------

    @register_command
    async def list_projects(self, app_handle: "AppHandle") -> ProjectListResult:
        """wire: projects.list_projects"""
        from lens.domains.projects.crud import list_projects_impl
        return await list_projects_impl(app_handle)

    @register_command
    async def discover_project_setup(self, app_handle: "AppHandle") -> ProjectSetupSuggestions:
        """wire: projects.discover_project_setup"""
        import asyncio
        from lens.domains.projects.discovery import discover_project_setup
        return await asyncio.to_thread(discover_project_setup)

    @register_command
    async def create_project(self, body: CreateProjectArgs, app_handle: "AppHandle") -> Project:
        """wire: projects.create_project"""
        from lens.domains.projects.crud import create_project_impl
        return await create_project_impl(body, app_handle)

    @register_command
    async def get_project(self, body: GetProjectArgs, app_handle: "AppHandle") -> ProjectDetail:
        """wire: projects.get_project"""
        from lens.domains.projects.crud import get_project_impl
        return await get_project_impl(body, app_handle)

    @register_command
    async def update_project(self, body: UpdateProjectArgs, app_handle: "AppHandle") -> Project:
        """wire: projects.update_project"""
        from lens.domains.projects.crud import update_project_impl
        return await update_project_impl(body, app_handle)

    @register_command
    async def save_project_asset(
        self,
        body: SaveProjectAssetArgs,
        app_handle: "AppHandle",
    ) -> SaveProjectAssetResult:
        """wire: projects.save_project_asset"""
        from lens.domains.projects.project_assets import save_project_asset_impl
        return await save_project_asset_impl(body, app_handle)

    @register_command
    async def read_project_asset(
        self,
        body: ReadProjectAssetArgs,
        app_handle: "AppHandle",
    ) -> ProjectAssetData | None:
        """wire: projects.read_project_asset"""
        from lens.domains.projects.project_assets import read_project_asset_impl
        return await read_project_asset_impl(body, app_handle)

    @register_command
    async def clear_project_asset(
        self,
        body: ClearProjectAssetArgs,
        app_handle: "AppHandle",
    ) -> Project:
        """wire: projects.clear_project_asset"""
        from lens.domains.projects.project_assets import clear_project_asset_impl
        return await clear_project_asset_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Project resources
    # ------------------------------------------------------------------

    @register_command
    async def add_project_resource(self, body: AddProjectResourceArgs, app_handle: "AppHandle") -> ProjectDetail:
        """wire: projects.add_project_resource"""
        from lens.domains.projects.crud import add_project_resource_impl
        return await add_project_resource_impl(body, app_handle)

    @register_command
    async def link_project_folder(self, body: LinkProjectFolderArgs, app_handle: "AppHandle") -> LinkProjectFolderResult:
        """wire: projects.link_project_folder"""
        from lens.domains.projects.folders import link_project_folder_impl
        return await link_project_folder_impl(body, app_handle)

    @register_command
    async def resolve_commits(self, body: ProjectResolveCommitsArgs, app_handle: "AppHandle") -> ProjectCommitsResult:
        """wire: projects.resolve_commits"""
        from lens.domains.projects.repo_commits import resolve_commits
        return await asyncio.to_thread(resolve_commits, body)

    @register_command
    async def read_commit(self, body: ProjectReadCommitArgs, app_handle: "AppHandle") -> ProjectCommitPreview:
        """wire: projects.read_commit"""
        from lens.domains.projects.repo_commits import read_commit
        return await asyncio.to_thread(read_commit, body)

    @register_command
    async def resolve_symbols(self, body: ProjectResolveSymbolsArgs, app_handle: "AppHandle") -> ProjectSymbolsResult:
        """wire: projects.resolve_symbols"""
        from lens.domains.projects.repo_symbols import resolve_symbols
        return await asyncio.to_thread(resolve_symbols, body)

    @register_command
    async def repo_branches(self, body: ProjectRepoBranchesArgs, app_handle: "AppHandle") -> ProjectRepoBranchesResult:
        """wire: projects.repo_branches"""
        from lens.domains.projects.repo_branches import repo_branches_impl
        return await repo_branches_impl(body, app_handle)

    @register_command
    async def set_workspace_owner(self, body: ProjectWorkspaceOwnerSetArgs, app_handle: "AppHandle") -> ProjectWorkspaceOwnerResult:
        """wire: projects.set_workspace_owner"""
        from lens.domains.projects.workspace_owner import set_workspace_owner_impl
        return await set_workspace_owner_impl(body, app_handle)

    @register_command
    async def update_project_resource(self, body: UpdateProjectResourceArgs, app_handle: "AppHandle") -> ProjectDetail:
        """wire: projects.update_project_resource"""
        from lens.domains.projects.crud import update_project_resource_impl
        return await update_project_resource_impl(body, app_handle)

    @register_command
    async def remove_project_resource(self, body: RemoveProjectResourceArgs, app_handle: "AppHandle") -> ProjectDetail:
        """wire: projects.remove_project_resource"""
        from lens.domains.projects.crud import remove_project_resource_impl
        return await remove_project_resource_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Project runtime links
    # ------------------------------------------------------------------

    @register_command
    async def add_project_runtime_link(self, body: AddProjectRuntimeLinkArgs, app_handle: "AppHandle") -> ProjectDetail:
        """wire: projects.add_project_runtime_link"""
        from lens.domains.projects.crud import add_project_runtime_link_impl
        return await add_project_runtime_link_impl(body, app_handle)

    @register_command
    async def remove_project_runtime_link(self, body: RemoveProjectRuntimeLinkArgs, app_handle: "AppHandle") -> ProjectDetail:
        """wire: projects.remove_project_runtime_link"""
        from lens.domains.projects.crud import remove_project_runtime_link_impl
        return await remove_project_runtime_link_impl(body, app_handle)

    @register_command
    async def add_scoped_project_runtime_link(self, body: AddScopedProjectRuntimeLinkArgs, app_handle: "AppHandle") -> ProjectRuntimeLinkReceipt:
        """wire: projects.add_scoped_project_runtime_link"""
        from lens.domains.projects.crud import add_scoped_project_runtime_link_impl
        return await add_scoped_project_runtime_link_impl(body, app_handle)

    @register_command
    async def remove_scoped_project_runtime_link(self, body: RemoveScopedProjectRuntimeLinkArgs, app_handle: "AppHandle") -> ProjectRuntimeLinkReceipt:
        """wire: projects.remove_scoped_project_runtime_link"""
        from lens.domains.projects.crud import remove_scoped_project_runtime_link_impl
        return await remove_scoped_project_runtime_link_impl(body, app_handle)

    @register_command
    async def relink_project_runtime_link(self, body: RelinkProjectRuntimeLinkArgs, app_handle: "AppHandle") -> RelinkProjectRuntimeLinkResult:
        """wire: projects.relink_project_runtime_link"""
        from lens.domains.projects.crud import relink_project_runtime_link_impl
        return await relink_project_runtime_link_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Project manager designation (C41). Trusted Projects host only; not
    # part of the scoped provider door.
    # ------------------------------------------------------------------

    @register_command
    async def project_manager_get(self, body: ProjectManagerGetArgs, app_handle: "AppHandle") -> ProjectManagerState:
        """wire: projects.project_manager_get"""
        from lens.domains.projects.project_manager import project_manager_get_impl
        return await project_manager_get_impl(body, app_handle)

    @register_command
    async def project_manager_initialise(self, body: ProjectManagerSelectArgs, app_handle: "AppHandle") -> ProjectManagerWriteResult:
        """wire: projects.project_manager_initialise"""
        from lens.domains.projects.project_manager import project_manager_initialise_impl
        return await project_manager_initialise_impl(body, app_handle)

    @register_command
    async def project_manager_set(self, body: ProjectManagerSelectArgs, app_handle: "AppHandle") -> ProjectManagerWriteResult:
        """wire: projects.project_manager_set"""
        from lens.domains.projects.project_manager import project_manager_set_impl
        return await project_manager_set_impl(body, app_handle)

    @register_command
    async def project_manager_clear(self, body: ProjectManagerChangeArgs, app_handle: "AppHandle") -> ProjectManagerWriteResult:
        """wire: projects.project_manager_clear"""
        from lens.domains.projects.project_manager import project_manager_clear_impl
        return await project_manager_clear_impl(body, app_handle)

    @register_command
    async def project_manager_reset_to_auto(self, body: ProjectManagerChangeArgs, app_handle: "AppHandle") -> ProjectManagerWriteResult:
        """wire: projects.project_manager_reset_to_auto"""
        from lens.domains.projects.project_manager import project_manager_reset_to_auto_impl
        return await project_manager_reset_to_auto_impl(body, app_handle)

    @register_command
    async def set_session_project(self, body: SetSessionProjectArgs, app_handle: "AppHandle") -> bool:
        """wire: projects.set_session_project"""
        from lens.domains.projects.crud import set_session_project_impl
        return await set_session_project_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Action items
    # ------------------------------------------------------------------

    @register_command
    async def action_items_list(self, app_handle: "AppHandle") -> ActionItemsListResult:
        """wire: projects.action_items_list"""
        from lens.domains.projects.action_items import action_items_list_impl
        return await action_items_list_impl(app_handle)

    @register_command
    async def action_board_changes_since(
        self,
        body: ActionBoardChangesSinceArgs,
        app_handle: "AppHandle",
    ) -> ActionBoardChangesSinceResult:
        """wire: projects.action_board_changes_since"""
        from lens.domains.projects import board_lane
        from lens.stores.blocking import run_blocking

        raw = await run_blocking(board_lane.hydrated_changes_since, int(body.after_seq))
        return ActionBoardChangesSinceResult.model_validate(raw)

    @register_command
    async def action_item_create(self, body: ActionItemCreateArgs, app_handle: "AppHandle") -> ActionItem:
        """wire: projects.action_item_create"""
        from lens.domains.projects.action_items import action_item_create_impl
        return await action_item_create_impl(body, app_handle, ticket=True)

    @register_command
    async def action_item_update(self, body: ActionItemUpdateArgs, app_handle: "AppHandle") -> ActionItem:
        """wire: projects.action_item_update"""
        from lens.domains.projects.action_items import action_item_update_impl
        return await action_item_update_impl(body, app_handle, ticket=True)

    @register_command
    async def action_item_label(self, body: ActionItemLabelArgs, app_handle: "AppHandle") -> ActionItem:
        """wire: projects.action_item_label"""
        from lens.domains.projects.action_items import action_item_label_impl
        from lens.domains.projects.ticket_rules import require_ticket_targets
        require_ticket_targets(body.id)
        return await action_item_label_impl(body, app_handle)

    @register_command
    async def action_item_delete(self, body: ActionItemDeleteArgs, app_handle: "AppHandle") -> bool:
        """wire: projects.action_item_delete"""
        from lens.domains.projects.action_items import action_item_delete_impl
        return await action_item_delete_impl(body, app_handle)

    @register_command
    async def action_item_check_duplicates(
        self, body: ActionItemCheckDuplicatesArgs, app_handle: "AppHandle"
    ) -> ActionItemCheckDuplicatesResult:
        """wire: projects.action_item_check_duplicates"""
        from lens.domains.projects.action_dedupe import action_item_check_duplicates_impl
        return await action_item_check_duplicates_impl(body, app_handle)

    @register_command
    async def action_item_archive(
        self, body: ActionItemArchiveArgs, app_handle: "AppHandle"
    ) -> ActionItem:
        """wire: projects.action_item_archive"""
        from lens.domains.projects.action_dedupe import action_item_archive_impl
        from lens.domains.projects.ticket_rules import require_ticket_targets
        require_ticket_targets(body.id, body.canonical_item_id)
        return await action_item_archive_impl(body, app_handle)

    @register_command
    async def action_item_restore(
        self, body: ActionItemRestoreArgs, app_handle: "AppHandle"
    ) -> ActionItem:
        """wire: projects.action_item_restore"""
        from lens.domains.projects.action_dedupe import action_item_restore_impl
        from lens.domains.projects.ticket_rules import require_ticket_targets
        require_ticket_targets(body.id)
        return await action_item_restore_impl(body, app_handle)

    @register_command
    async def action_items_archived_list(
        self, body: ActionItemsArchivedListArgs, app_handle: "AppHandle"
    ) -> ActionItemsListResult:
        """wire: projects.action_items_archived_list"""
        from lens.domains.projects.action_dedupe import action_items_archived_list_impl
        return await action_items_archived_list_impl(body, app_handle)

    @register_command
    async def action_items_search(
        self, body: ActionItemsSearchArgs, app_handle: "AppHandle"
    ) -> ActionItemsSearchResult:
        """wire: projects.action_items_search"""
        from lens.domains.projects.ticket_search_index import action_items_search_impl
        return await action_items_search_impl(body, app_handle)

    @register_command
    async def action_items_search_rebuild(
        self, body: ActionItemsSearchRebuildArgs, app_handle: "AppHandle"
    ) -> ActionItemsSearchRebuildResult:
        """wire: projects.action_items_search_rebuild"""
        from lens.domains.projects.ticket_search_index import action_items_search_rebuild_impl
        return await action_items_search_rebuild_impl(body, app_handle)

    @register_command
    async def action_dedupe_sweep(
        self, body: ActionDedupeSweepArgs, app_handle: "AppHandle"
    ) -> ActionDedupeSweepResult:
        """wire: projects.action_dedupe_sweep"""
        from lens.domains.projects.action_dedupe_sweep import action_dedupe_sweep_impl
        return await action_dedupe_sweep_impl(body, app_handle)

    @register_command
    async def action_dedupe_sweep_schedule_get(
        self, app_handle: "AppHandle"
    ) -> ActionDedupeSweepSchedule:
        """wire: projects.action_dedupe_sweep_schedule_get"""
        from lens.domains.projects.action_dedupe_sweep import action_dedupe_sweep_schedule_get_impl
        return await action_dedupe_sweep_schedule_get_impl(app_handle)

    @register_command
    async def action_dedupe_sweep_schedule_set(
        self, body: ActionDedupeSweepScheduleSetArgs, app_handle: "AppHandle"
    ) -> ActionDedupeSweepSchedule:
        """wire: projects.action_dedupe_sweep_schedule_set"""
        from lens.domains.projects.action_dedupe_sweep import action_dedupe_sweep_schedule_set_impl
        return await action_dedupe_sweep_schedule_set_impl(body, app_handle)

    @register_command
    async def action_items_group_into_story(
        self, body: ActionItemsGroupIntoStoryArgs, app_handle: "AppHandle"
    ) -> ActionItemsGroupIntoStoryResult:
        """wire: projects.action_items_group_into_story"""
        from lens.domains.projects.action_items import action_items_group_into_story_impl
        return await action_items_group_into_story_impl(body, app_handle)

    @register_command
    async def ticket_work_link(self, body: TicketWorkLinkArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: projects.ticket_work_link"""
        from lens.domains.projects.ticket_rules import link_work
        from lens.stores.blocking import run_blocking
        return await run_blocking(link_work, body)

    @register_command
    async def ticket_nudge(self, body: TicketNudgeArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: projects.ticket_nudge"""
        from lens.domains.projects.done_check import local_command
        return await local_command(body, app_handle)

    @register_command
    async def ticket_review(self, body: TicketReviewArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: projects.ticket_review"""
        from lens.domains.projects.done_check import local_command
        return await local_command(body, app_handle)

    @register_command
    async def ticket_done_check(self, body: TicketDoneCheckArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: projects.ticket_done_check"""
        from lens.domains.projects.done_check import local_command
        return await local_command(body, app_handle)

    @register_command
    async def action_item_updates_list(
        self, body: ActionItemUpdatesListArgs, app_handle: "AppHandle"
    ) -> ActionItemUpdatesListResult:
        """wire: projects.action_item_updates_list"""
        from lens.domains.projects.action_item_updates import action_item_updates_list_impl
        from lens.domains.projects.ticket_rules import require_ticket_targets
        require_ticket_targets(body.item_id)
        return await action_item_updates_list_impl(body, app_handle)

    @register_command
    async def action_item_notes_matching(
        self, body: ActionItemNotesMatchingArgs, app_handle: "AppHandle"
    ) -> ActionItemNotesResult:
        """wire: projects.action_item_notes_matching"""
        from lens.domains.projects.action_item_updates import notes_matching
        from lens.domains.projects.action_items import _read_connection
        from lens.stores.blocking import run_blocking

        def read() -> ActionItemNotesResult:
            with _read_connection() as conn:
                return ActionItemNotesResult(notes=notes_matching(conn, body.forms, body.item_id))

        return await run_blocking(read)

    @register_command
    async def action_item_update_add(
        self, body: ActionItemUpdateAddArgs, app_handle: "AppHandle"
    ) -> ActionItemUpdate:
        """wire: projects.action_item_update_add"""
        from lens.domains.projects.action_item_updates import action_item_update_add_impl
        from lens.domains.projects.ticket_rules import require_ticket_targets
        require_ticket_targets(body.item_id)
        return await action_item_update_add_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Action item associations (documents & ticket links)
    # ------------------------------------------------------------------

    @register_command
    async def action_item_associations_list(
        self, body: ActionItemAssociationsListArgs, app_handle: "AppHandle"
    ) -> ActionItemAssociationsResult:
        """wire: projects.action_item_associations_list"""
        from lens.domains.projects.action_item_associations import action_item_associations_list_impl
        return await action_item_associations_list_impl(body, app_handle)

    @register_command
    async def action_item_document_add(
        self, body: ActionItemDocumentAddArgs, app_handle: "AppHandle"
    ) -> ActionItemDocument:
        """wire: projects.action_item_document_add"""
        from lens.domains.projects.action_item_associations import action_item_document_add_impl
        return await action_item_document_add_impl(body, app_handle)

    @register_command
    async def action_item_document_remove(
        self, body: ActionItemDocumentRemoveArgs, app_handle: "AppHandle"
    ) -> bool:
        """wire: projects.action_item_document_remove"""
        from lens.domains.projects.action_item_associations import action_item_document_remove_impl
        return await action_item_document_remove_impl(body, app_handle)

    @register_command
    async def action_item_document_read_image(
        self, body: ActionItemDocumentReadImageArgs, app_handle: "AppHandle"
    ) -> ActionItemDocumentImageResult:
        """wire: projects.action_item_document_read_image"""
        from lens.domains.projects.action_item_associations import action_item_document_read_image_impl
        return await action_item_document_read_image_impl(body, app_handle)

    @register_command
    async def action_item_link_add(
        self, body: ActionItemLinkAddArgs, app_handle: "AppHandle"
    ) -> ActionItemLink:
        """wire: projects.action_item_link_add"""
        from lens.domains.projects.action_item_associations import action_item_link_add_impl
        from lens.domains.projects.ticket_rules import require_ticket_targets
        require_ticket_targets(body.source_item_id, body.target_item_id)
        return await action_item_link_add_impl(body, app_handle)

    @register_command
    async def action_item_link_update(
        self, body: ActionItemLinkUpdateArgs, app_handle: "AppHandle"
    ) -> ActionItemLink:
        """wire: projects.action_item_link_update"""
        from lens.domains.projects.action_item_associations import action_item_link_update_impl
        return await action_item_link_update_impl(body, app_handle)

    @register_command
    async def action_item_link_remove(
        self, body: ActionItemLinkRemoveArgs, app_handle: "AppHandle"
    ) -> bool:
        """wire: projects.action_item_link_remove"""
        from lens.domains.projects.action_item_associations import action_item_link_remove_impl
        return await action_item_link_remove_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Action Board tracks
    # ------------------------------------------------------------------

    @register_command
    async def action_tracks_list(self, body: ActionTracksListArgs, app_handle: "AppHandle") -> ActionTracksListResult:
        """wire: projects.action_tracks_list"""
        from lens.domains.projects.action_tracks import action_tracks_list_impl
        return await action_tracks_list_impl(body, app_handle)

    @register_command
    async def action_track_create(self, body: ActionTrackCreateArgs, app_handle: "AppHandle") -> ActionTrack:
        """wire: projects.action_track_create"""
        from lens.domains.projects.action_tracks import action_track_create_impl
        return await action_track_create_impl(body, app_handle)

    @register_command
    async def action_track_update(self, body: ActionTrackUpdateArgs, app_handle: "AppHandle") -> ActionTrack:
        """wire: projects.action_track_update"""
        from lens.domains.projects.action_tracks import action_track_update_impl
        return await action_track_update_impl(body, app_handle)

    @register_command
    async def action_tracks_reorder(self, body: ActionTracksReorderArgs, app_handle: "AppHandle") -> ActionTracksListResult:
        """wire: projects.action_tracks_reorder"""
        from lens.domains.projects.action_tracks import action_tracks_reorder_impl
        return await action_tracks_reorder_impl(body, app_handle)

    @register_command
    async def action_track_delete(self, body: ActionTrackDeleteArgs, app_handle: "AppHandle") -> ActionTrackDeleteResult:
        """wire: projects.action_track_delete"""
        from lens.domains.projects.action_tracks import action_track_delete_impl
        return await action_track_delete_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Action Board columns (C37 "Columns"): the board's own administration door
    # ------------------------------------------------------------------

    @register_command
    async def action_columns_list(self, body: ActionColumnsListArgs, app_handle: "AppHandle") -> ActionColumnsResult:
        """wire: projects.action_columns_list"""
        from lens.domains.projects.action_columns import action_columns_list_impl
        return await action_columns_list_impl(body, app_handle)

    @register_command
    async def action_column_create(self, body: ActionColumnCreateArgs, app_handle: "AppHandle") -> ActionColumnsResult:
        """wire: projects.action_column_create"""
        from lens.domains.projects.action_columns import action_column_create_impl
        return await action_column_create_impl(body, app_handle)

    @register_command
    async def action_column_update(self, body: ActionColumnUpdateArgs, app_handle: "AppHandle") -> ActionColumnsResult:
        """wire: projects.action_column_update"""
        from lens.domains.projects.action_columns import action_column_update_impl
        return await action_column_update_impl(body, app_handle)

    @register_command
    async def action_columns_reorder(self, body: ActionColumnsReorderArgs, app_handle: "AppHandle") -> ActionColumnsResult:
        """wire: projects.action_columns_reorder"""
        from lens.domains.projects.action_columns import action_columns_reorder_impl
        return await action_columns_reorder_impl(body, app_handle)

    @register_command
    async def action_column_delete(self, body: ActionColumnDeleteArgs, app_handle: "AppHandle") -> ActionColumnsResult:
        """wire: projects.action_column_delete"""
        from lens.domains.projects.action_columns import action_column_delete_impl
        return await action_column_delete_impl(body, app_handle)

    @register_command
    async def action_column_set_fallback(self, body: ActionColumnFallbackArgs, app_handle: "AppHandle") -> ActionColumnsResult:
        """wire: projects.action_column_set_fallback"""
        from lens.domains.projects.action_columns import action_column_set_fallback_impl
        return await action_column_set_fallback_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Action Board decisions (C43): insert-only create, revision-checked
    # transitions, bounded reads. No edit, delete or import verb.
    # ------------------------------------------------------------------

    @register_command
    async def action_decision_get(self, body: ActionDecisionGetArgs, app_handle: "AppHandle") -> ActionDecision:
        """wire: projects.action_decision_get"""
        from lens.domains.projects.action_decisions import action_decision_get_impl
        return await action_decision_get_impl(body, app_handle)

    @register_command
    async def action_decisions_get(self, body: ActionDecisionsGetArgs, app_handle: "AppHandle") -> ActionDecisionsGetResult:
        """wire: projects.action_decisions_get"""
        from lens.domains.projects.action_decisions import action_decisions_get_impl
        return await action_decisions_get_impl(body, app_handle)

    @register_command
    async def action_decisions_list(self, body: ActionDecisionsListArgs, app_handle: "AppHandle") -> ActionDecisionsListResult:
        """wire: projects.action_decisions_list"""
        from lens.domains.projects.action_decisions import action_decisions_list_impl
        return await action_decisions_list_impl(body, app_handle)

    @register_command
    async def action_decision_create(self, body: ActionDecisionCreateArgs, app_handle: "AppHandle") -> ActionDecision:
        """wire: projects.action_decision_create"""
        from lens.domains.projects.action_decisions import action_decision_create_impl
        return await action_decision_create_impl(body, app_handle)

    @register_command
    async def action_decision_metadata_update(self, body: ActionDecisionMetadataUpdateArgs, app_handle: "AppHandle") -> ActionDecisionWriteResult:
        """wire: projects.action_decision_metadata_update"""
        from lens.domains.projects.action_decisions import action_decision_metadata_update_impl
        return await action_decision_metadata_update_impl(body, app_handle)

    @register_command
    async def action_decision_outcome_prepare(self, body: DecisionOutcomePrepareArgs, app_handle: "AppHandle") -> DecisionOutcome:
        """wire: projects.action_decision_outcome_prepare"""
        from lens.domains.projects.action_decision_outcomes import prepare_impl
        return await prepare_impl(body, app_handle)

    @register_command
    async def action_decision_outcome_receipt(self, body: DecisionOutcomeReceiptArgs, app_handle: "AppHandle") -> DecisionOutcome:
        """wire: projects.action_decision_outcome_receipt"""
        from lens.domains.projects.action_decision_outcomes import receipt_impl
        return await receipt_impl(body, app_handle)

    @register_command
    async def action_decision_answer(self, body: ActionDecisionAnswerArgs, app_handle: "AppHandle") -> ActionDecisionWriteResult:
        """wire: projects.action_decision_answer"""
        from lens.domains.projects.action_decisions import action_decision_answer_impl
        return await action_decision_answer_impl(body, app_handle)

    @register_command
    async def action_decision_reopen(self, body: ActionDecisionReopenArgs, app_handle: "AppHandle") -> ActionDecisionWriteResult:
        """wire: projects.action_decision_reopen"""
        from lens.domains.projects.action_decisions import action_decision_reopen_impl
        return await action_decision_reopen_impl(body, app_handle)

    @register_command
    async def action_decision_withdraw(self, body: ActionDecisionWithdrawArgs, app_handle: "AppHandle") -> ActionDecisionWriteResult:
        """wire: projects.action_decision_withdraw"""
        from lens.domains.projects.action_decisions import action_decision_withdraw_impl
        return await action_decision_withdraw_impl(body, app_handle)

    @register_command
    async def action_decision_events_list(self, body: ActionDecisionEventsListArgs, app_handle: "AppHandle") -> ActionDecisionEventsListResult:
        """wire: projects.action_decision_events_list"""
        from lens.domains.projects.action_decisions import action_decision_events_list_impl
        return await action_decision_events_list_impl(body, app_handle)

    # ------------------------------------------------------------------
    # Needs-you cross-project attention queue
    # ------------------------------------------------------------------

    @register_command
    async def needs_you_list(self, body: NeedsYouListArgs, app_handle: "AppHandle") -> NeedsYouListResult:
        """wire: projects.needs_you_list"""
        from lens.domains.projects.needs_you import needs_you_list_impl
        return await needs_you_list_impl(body, app_handle)

    @register_command
    async def needs_badge_count(
        self, body: ProjectsNeedsBadgeCountArgs, app_handle: "AppHandle"
    ) -> ProjectsNeedsBadgeCountResult:
        """wire: projects.needs_badge_count"""
        from lens.domains.projects.needs_badge import projects_needs_badge_count_impl
        return await projects_needs_badge_count_impl(body, app_handle)

    @register_command
    async def needs_you_request(self, body: NeedsYouRequestArgs, app_handle: "AppHandle") -> NeedsYouRequestResult:
        """wire: projects.needs_you_request"""
        from lens.domains.projects.needs_you import needs_you_request_impl
        return await needs_you_request_impl(body, app_handle)

    @register_command
    async def needs_you_resolve(self, body: NeedsYouResolveArgs, app_handle: "AppHandle") -> NeedsYouResolveResult:
        """wire: projects.needs_you_resolve"""
        from lens.domains.projects.needs_you import needs_you_resolve_impl
        return await needs_you_resolve_impl(body, app_handle)

    @register_command
    async def needs_you_push_vapid_key(
        self, body: NeedsYouPushVapidKeyArgs, app_handle: "AppHandle"
    ) -> NeedsYouPushVapidKeyResult:
        """wire: projects.needs_you_push_vapid_key"""
        from lens.domains.projects.phone_push import needs_you_push_vapid_key_impl
        return await needs_you_push_vapid_key_impl(body, app_handle)

    @register_command
    async def needs_you_push_subscribe(
        self, body: NeedsYouPushSubscribeArgs, app_handle: "AppHandle"
    ) -> NeedsYouPushSubscribeResult:
        """wire: projects.needs_you_push_subscribe"""
        from lens.domains.projects.phone_push import needs_you_push_subscribe_impl
        return await needs_you_push_subscribe_impl(body, app_handle)

    @register_command
    async def needs_you_push_unsubscribe(
        self, body: NeedsYouPushUnsubscribeArgs, app_handle: "AppHandle"
    ) -> NeedsYouPushUnsubscribeResult:
        """wire: projects.needs_you_push_unsubscribe"""
        from lens.domains.projects.phone_push import needs_you_push_unsubscribe_impl
        return await needs_you_push_unsubscribe_impl(body, app_handle)

    @register_command
    async def needs_you_push_deliver(
        self, body: dict[str, Any], app_handle: "AppHandle"
    ) -> dict[str, int]:
        """wire: projects.needs_you_push_deliver"""
        import asyncio
        from lens.domains.projects.phone_push import deliver_needs_you_push_sync
        return await asyncio.to_thread(deliver_needs_you_push_sync, dict(body))

    # ------------------------------------------------------------------
    # Display aliases (T-12, TR-3, TH-7, D-4)
    # ------------------------------------------------------------------

    @register_command
    async def ref_lookup(self, body: RefLookupArgs, app_handle: "AppHandle") -> RefLookupResult:
        """wire: projects.ref_lookup"""
        from lens.domains.projects.refs import ref_lookup_impl
        return await ref_lookup_impl(body, app_handle)

    @register_command
    async def project_activity_list(
        self, body: ProjectActivityListArgs, app_handle: "AppHandle"
    ) -> ProjectActivityListResult:
        """wire: projects.project_activity_list"""
        from lens.domains.projects.project_activity import project_activity_list_impl
        return await project_activity_list_impl(body, app_handle)

    @register_command
    async def role_policy_get(self, body: _RolePolicyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: projects.role_policy_get"""
        from lens.domains.projects.role_policies import get_policy
        d = body.model_dump()
        pid = str(d.get("projectId") or d.get("project_id") or "")
        return get_policy(pid)

    @register_command
    async def role_policy_set(self, body: _RolePolicyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: projects.role_policy_set"""
        from lens.bridge_events import emit_change
        from lens.domains.projects.role_policies import patch_policy, set_policy
        d = body.model_dump()
        pid = str(d.get("projectId") or d.get("project_id") or "")
        policy = d.get("policy") if isinstance(d.get("policy"), dict) else d
        if d.get("patch") is True:
            result = patch_policy(pid, policy)
        else:
            result = set_policy(pid, policy)
        emit_change(app_handle, "projects_changed", {"id": pid, "role_policy": True})
        return result
