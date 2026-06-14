"""Concierge commands — deferred pending runtime_registry migration.

project_status_digest: needs _read_project_sessions → _meta_to_model → runtime_registry._runtime_registry
ensure_project_concierge_session: needs _new_chat_profile_bundle, bridge_stores.SESSION_UI_CACHE, ensure_manifest, _meta_to_model
"""
