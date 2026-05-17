import unittest

from lens.rendering import RenderKind, project_auxiliary_message


class AuxiliaryBranchProjectionTests(unittest.TestCase):
    def test_user_introspective_row_is_wake_ingress(self):
        row = project_auxiliary_message({
            "content": '<introspective-thoughts from="wake-context">check</introspective-thoughts>',
            "role": "user",
        })

        self.assertEqual(row["render_kind"], RenderKind.PEER_INGRESS.value)
        self.assertEqual(row["xml_kind"], "introspective_thoughts")

    def test_user_context_blob_with_introspective_tag_is_still_ingress(self):
        row = project_auxiliary_message({
            "content": (
                "<ctx>User row</ctx>\n"
                '<introspective-thoughts from="wake-context">check</introspective-thoughts>'
            ),
            "role": "user",
        })

        self.assertEqual(row["render_kind"], RenderKind.PEER_INGRESS.value)

    def test_assistant_introspective_row_is_overseer_thought(self):
        row = project_auxiliary_message({
            "content": "<introspective-thoughts>thinking</introspective-thoughts>",
            "role": "assistant",
        })

        self.assertEqual(row["render_kind"], RenderKind.PEER_THOUGHT.value)

    def test_internal_thought_projects_to_internal_thought(self):
        row = project_auxiliary_message({
            "content": "<internal_thoughts>remember this</internal_thoughts>",
            "role": "assistant",
        })

        self.assertEqual(row["render_kind"], RenderKind.INTERNAL_THOUGHT.value)

    def test_worker_context_before_auxiliary_boundary_uses_copy_renderer(self):
        row = project_auxiliary_message(
            {
                "content": "I am the worker context copied into the Overseer view.",
                "role": "assistant",
            },
            before_auxiliary_boundary=True,
        )

        self.assertEqual(row["render_kind"], RenderKind.WORKER_CONTEXT_COPY.value)
