"""Projects domain command service."""
from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    ProjectDashboardLayoutArgs,
    ProjectDashboardLayoutResult,
    ProjectDashboardLayoutWriteArgs,
    ProjectDoc,
    ProjectDocIndexArgs,
    ProjectDocIndexResult,
    ProjectDocPromoteArgs,
    ProjectDocReadArgs,
    ProjectDocWriteArgs,
    ProjectDocsListArgs,
    ProjectDocsListResult,
    ProjectGitChangesArgs,
    ProjectGitChangesResult,
    ProjectPlanCommentAddArgs,
    ProjectPlanCommentReplyArgs,
    ProjectPlanCommentResolveArgs,
    ProjectPlanCommentsGetArgs,
    ProjectPlanCommentsResult,
    ProjectWorkspaceArgs,
    ProjectWorkspaceResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


class ProjectsService(CommandService):
    name = "projects"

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
    async def project_doc_promote(self, body: ProjectDocPromoteArgs, app_handle: "AppHandle") -> ProjectDoc:
        """wire: projects.project_doc_promote"""
        from lens.domains.projects.docs import project_doc_promote_impl
        return await project_doc_promote_impl(body, app_handle)

    @register_command
    async def project_doc_index(self, body: ProjectDocIndexArgs, app_handle: "AppHandle") -> ProjectDocIndexResult:
        """wire: projects.project_doc_index"""
        from lens.domains.projects.docs import project_doc_index_impl
        return await project_doc_index_impl(body, app_handle)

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
    async def open_project_workspace(self, body: ProjectWorkspaceArgs, app_handle: "AppHandle") -> ProjectWorkspaceResult:
        """wire: projects.open_project_workspace"""
        from lens.domains.projects.workspace import open_project_workspace_impl
        return await open_project_workspace_impl(body, app_handle)
