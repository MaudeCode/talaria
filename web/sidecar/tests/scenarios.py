"""Ordered sidecar scenarios shared by the pytest suite and the fixture recorder.

Each scenario is ``(method, params)`` executed against one sidecar with an
isolated HERMES_HOME. ``{home}`` and ``{profile}`` are substituted; results
are validated against the contracts package JSON Schemas and, in record mode,
written as fixtures with the temporary paths normalized back to placeholders.
Methods that need credentials or the network are exercised only for their
fail-closed shapes.
"""

from __future__ import annotations

SCENARIOS: list[tuple[str, dict]] = [
    ("redaction.policy", {}),
    ('drafts.review', {'profile_home': '{home}', 'session_id': 'fixture-session', 'draft_id': 'd_1234abcd', 'card': 1, 'action': 'read'}),
    ("chat.context_detail", {"profile_home": "{home}", "session_id": "context-not-built", "model": None, "model_provider": None, "workspace": None}),
    ("chat.prompt_cache", {"profile_home": "{home}", "session_id": "context-not-built", "model": None, "model_provider": None}),
    ("chat.release_vault", {"session_id": "never-unlocked"}),
    ("chat.plan_gauge", {"profile_home": "{home}", "session_id": "context-not-built"}),
    ("chat.session_open", {"profile_home": "{home}", "session_id": "opening-chat", "reason": "resume"}),
    ("chat.prompt_policy", {"profile_home": "{home}"}),
    ("chat.finalize_session", {"profile_home": "{home}", "session_id": "finalize-test", "reason": "clear"}),
    ("chat.finalize_session", {"profile_home": "{home}", "session_id": "archive-test", "reason": "archive", "lineage": ["archive-test", "archive-tip"]}),
    ("runtime.status", {}),
    ("runtime.agent_recovery", {"probe": True}),
    ("runtime.agent_update_channel", {"action": "status"}),
    ("runtime.ensure_current", {}),
    ("runtime.env", {"set": {"TALARIA_SCENARIO_KEY": "sk-synthetic"}, "unset": ["TALARIA_SCENARIO_KEY"]}),
    ("rpc.methods", {}),
    ("rpc.cancel", {"id": 424242}),
    # goals
    ("goals.get", {"session_id": "sess-1", "profile_home": "{home}"}),
    ("goals.command", {"session_id": "sess-1", "profile_home": "{home}", "args": "ship the sidecar"}),
    ("goals.snapshot", {"session_id": "sess-1", "profile_home": "{home}"}),
    ("goals.evaluate", {"session_id": "sess-1", "profile_home": "{home}", "last_response": "Done: the sidecar shipped."}),
    ("goals.command", {"session_id": "sess-1", "profile_home": "{home}", "args": "pause"}),
    ("goals.command", {"session_id": "sess-1", "profile_home": "{home}", "args": "resume"}),
    ("goals.restore", {"session_id": "sess-1", "profile_home": "{home}", "snapshot": None}),
    ("goals.command", {"session_id": "sess-1", "profile_home": "{home}", "args": "clear"}),
    ("toolsets.catalog", {"profile_home": "{home}", "enabled_toolsets": None}),
    ("toolsets.defaults", {"profile_home": "{home}"}),
    ("toolsets.set_default", {"profile_home": "{home}", "name": "talaria", "enabled": True}),
    # commands / plugins
    ("commands.registry", {"profile_home": "{home}"}),
    ("commands.exec", {"profile_home": "{home}", "command": "/reload-skills"}),
    ("commands.moa_preset", {"profile_home": "{home}", "preset": None}),
    # TAL-817: the first entry is FakeSidecar's default, so slash text in server tests stays the user's own message.
    ("commands.expand_prompt", {"profile_home": "{home}", "command": "/etc/hosts looks wrong", "workspace": "{home}", "enabled_toolsets": None}),
    ("commands.expand_prompt", {"profile_home": "{home}", "command": "/plan add a dark mode", "workspace": "{home}", "enabled_toolsets": None}),
    ("plugins.list", {"profile_home": "{home}"}),
    ("plugins.buffers", {"profile_home": "{home}", "session_id": "synthetic-no-buffers", "action": "list"}),
    ("plugins.meshy", {"profile_home": "{home}", "action": "overview"}),
    ("plugins.dashboard_list", {"profile_home": "{home}"}),
    ("plugins.dashboard_asset", {"profile_home": "{home}", "name": "not-installed", "path": "dist/index.html"}),
    ("plugins.dashboard_request", {"profile_home": "{home}", "name": "not-installed", "path": "/", "method": "GET", "query": "", "headers": {}, "body": "", "authenticated": True, "websocket": False}),
    ("plugins.providers", {"profile_home": "{home}"}),
    ("plugins.off_peak_status", {"profile_home": "{home}", "plugin": "offpeak-bekci"}),
    ("plugins.isolation", {"base_home": "{home}"}),
    # profiles
    ("profiles.list", {"base_home": "{home}"}),
    ("profiles.create", {"base_home": "{home}", "name": "alpha"}),
    ("profiles.import", {"profile_home": "{profile}", "action": "discover"}),
    ("profiles.skills_stats", {"profile_home": "{profile}"}),
    ("profiles.skills_stats_invalidate", {"profile_home": "{profile}"}),
    ("gateway.mode", {"profile_home": "{home}", "name": "default", "is_default": True}),
    ("gateway.ownership", {"profile_home": "{home}", "port": 8642}),
    ("gateway.session", {"profile_home": "{home}", "session_id": "not-running", "action": "snapshot"}),
    ("gateway.create", {"profile_home": "{home}", "probe": True}),
    ("gateway.groups", {"profile_home": "{home}", "subject": "fixture-owner", "operation": {"action": "capabilities"}}),
    # TAL-2684: a chat that is not the profile's canonical Bot Chat never reaches an owner.
    ("gateway.bot_deliveries", {"profile_home": "{home}", "session_id": "not-running"}),
    ("gateway.mode", {"profile_home": "{profile}", "name": "alpha", "is_default": False}),
    # skills (the seeded profile has bundled skills)
    ("skills.list", {"profile_home": "{profile}"}),
    ("skills.list", {"profile_home": "{profile}", "category": "apple"}),
    ("skills.find", {"profile_home": "{profile}", "name": "apple-notes"}),
    ("skills.set_locked", {"profile_home": "{profile}", "name": "does-not-exist", "locked": True}),
    ("skills.view", {"profile_home": "{profile}", "name": "apple-notes"}),
    ("skills.view", {"profile_home": "{profile}", "name": "does-not-exist"}),
    ("skills.revisions", {"profile_home": "{profile}", "name": "apple-notes"}),
    ("skills.replay_plan", {"profile_home": "{profile}", "name": "apple-notes", "baseline": "a" * 64, "candidate": "b" * 64}),
    # skill bundles (run_scenarios seeds the profile's media-kit bundle; one member is not installed)
    ("commands.bundles", {"profile_home": "{profile}"}),
    ("commands.bundle_resolve", {"profile_home": "{profile}", "command": "/media-kit find a cat"}),
    ("profiles.set_meta", {"base_home": "{home}", "name": "alpha", "display_name": "Alpha Scout", "description": "Reads the news."}),
    ("profiles.set_meta", {"base_home": "{home}", "name": "alpha", "display_name": ""}),
    ("profiles.delete", {"base_home": "{home}", "name": "alpha"}),
    # kanban
    ("kanban.boards", {"profile_home": "{home}"}),
    ("kanban.create_board", {"profile_home": "{home}", "board_spec": {"slug": "experiments", "name": "Experiments"}}),
    ("kanban.update_board", {"profile_home": "{home}", "slug": "experiments", "board_spec": {"description": "scratch"}}),
    ("kanban.switch_board", {"profile_home": "{home}", "slug": "experiments"}),
    ("kanban.switch_board", {"profile_home": "{home}", "slug": "default"}),
    ("kanban.delete_board", {"profile_home": "{home}", "slug": "experiments"}),
    ("kanban.create_task", {"profile_home": "{home}", "task": {"title": "first task", "body": "details", "priority": 2}}),
    ("kanban.create_task", {"profile_home": "{home}", "task": {"title": "second task"}}),
    ("kanban.board", {"profile_home": "{home}"}),
    ("kanban.inspection", {"profile_home": "{home}"}),
    ("kanban.inspection", {"profile_home": "{home}", "search": "SECOND", "assignee": None}),
    ("kanban.board", {"profile_home": "{home}", "since": 10_000}),
    ("kanban.config", {"profile_home": "{home}"}),
    ("kanban.stats", {"profile_home": "{home}"}),
    ("kanban.assignees", {"profile_home": "{home}"}),
    ("kanban.normalize_board", {"profile_home": "{home}", "board": "default"}),
    ("kanban.events", {"profile_home": "{home}", "since": 0, "limit": 50}),
    ("kanban.dispatch", {"profile_home": "{home}", "dry_run": True}),
    # state_db
    ("state_db.sync_usage", {"profile_home": "{home}", "session_id": "webui-1", "input_tokens": 10, "output_tokens": 5, "title": "Hello", "message_count": 2}),
    ("state_db.sync_title", {"profile_home": "{home}", "session_id": "webui-1", "title": "Hello again"}),
    ("state_db.request_prompt_refresh", {"profile_home": "{home}"}),
    ("state_db.append_message", {"profile_home": "{home}", "session_id": "webui-1", "role": "tool", "content": "{\"_handoff_summary_card\": true, \"session_id\": \"webui-1\", \"summary\": \"- Ship it.\"}", "tool_name": "handoff_summary", "timestamp": 1.0}),
    ("state_db.delete_cli_session", {"profile_home": "{home}", "session_id": "cli-1"}),
    ("state_db.delete_cli_session", {"profile_home": "{home}", "session_id": "missing"}),
    ("state_db.prune_advice", {"profile_home": "{home}"}),
    # mcp / stt / usage (a provider with no account-usage fetcher answers offline)
    ("mcp.cost_policies", {"profile_home": "{home}", "servers": {"paid": {"command": "never-spawn", "tool_costs": {"search": {"credits": [1, 3], "note": "estimate"}}, "spend_limit": 5}}}),
    ("mcp.probe_targets", {"profile_home": "{home}", "servers": {"remote": {"url": "https://mcp.invalid/mcp", "headers": {"Authorization": "Bearer ${TALARIA_SCENARIO_UNSET}", "X-Literal": "literal-value"}}, "local": {"command": "never-spawn"}}}),
    ("mcp.status", {"profile_home": "{home}"}),
    ("mcp.registry_tools", {"profile_home": "{home}"}),
    ("mcp.events", {"profile_home": "{home}", "servers": {"events": {"command": "never-spawn", "events": True}}}),
    ("mcp.package_servers", {"profile_home": "{home}"}),
    ("stt.capability", {"profile_home": "{home}"}),
    ("tts.voice", {"profile_home": "{home}"}),
    ("plugins.media_models", {"profile_home": "{home}"}),
    # TAL-2380: a home whose owner is not running has no screen; the call never starts one.
    ("display.status", {"profile_home": "{home}"}),
    ("stt.warm", {"profile_home": "{home}"}),
    ("usage.account", {"profile_home": "{home}", "provider": "zai"}),
    ("usage.pool", {"profile_home": "{home}", "provider": "deepseek"}),
    ("usage.pool_providers", {"profile_home": "{home}"}),
    ("usage.balance", {"profile_home": "{home}", "provider": "deepseek"}),
    ("usage.limits", {"profile_home": "{home}", "providers": [{"slug": "deepseek", "models": ["deepseek-chat"]}]}),
    # cron
    ("cron.blueprints", {"profile_home": "{home}"}),
    ("cron.blueprint_fill", {"profile_home": "{home}", "key": "morning-brief", "values": {"time": "08:30"}}),
    ("cron.list", {"profile_home": "{home}", "probe_store": True}),
    ("cron.create", {"profile_home": "{home}", "job": {"schedule": "0 9 * * *", "prompt": "say hi", "name": "hello", "timezone": "America/New_York", "catch_up": False, "grace_minutes": 30}}),
    ("cron.delivery_options", {"profile_home": "{home}"}),
    ("cron.status", {}),
    # providers / models / aux / text / process
    ("config.get", {"profile_home": "{home}", "config_path": "{home}/config.yaml"}),
    ("config.declares_key", {"key": "compression.prepare_ahead"}),
    ("config.declares_key", {"key": "hosted_rooms.discussion.max_rounds"}),
    ("config.declares_key", {"key": "security.redact_phone_numbers"}),
    ("config.declares_key", {"key": "security.require_https_downloads"}),
    ("config.declares_key", {"key": "skills.index_desc_limit"}),
    ("config.declares_key", {"key": "x_search.provider"}),
    ("config.env_catalog", {"profile_home": "{home}"}),
    ("config.env_write", {"profile_home": "{home}", "updates": {"TALARIA_FIXTURE_KEY": "sk-fixture-1234", "TALARIA_ABSENT_KEY": None}}),
    ("models.reasoning_efforts", {"profile_home": "{home}", "model": "claude-sonnet-4-6", "provider": "anthropic"}),
    # TAL-901: a top-level block entry, case-folded, after the Agent's built-ins.
    ("personalities.list", {"config": {"personalities": {"Reviewer": "You review code tersely."}}}),
    ("providers.nous_account", {"profile_home": "{home}"}),
    ("providers.auth_status", {"profile_home": "{home}", "provider": "anthropic"}),
    ("providers.model_ids", {"profile_home": "{home}", "provider": "anthropic"}),
    ("providers.local_models", {"profile_home": "{home}"}),
    ("models.speed_tiers", {"profile_home": "{home}", "routes": [
        {"model": "gpt-6-astra", "provider": "openai-codex", "base_url": "https://chatgpt.com/backend-api/codex"},
        {"model": "gpt-6-sol", "provider": "openai-codex", "base_url": "https://chatgpt.com/backend-api/codex"},
        {"model": "gpt-6.1-sol", "provider": "openai-api", "base_url": "https://api.openai.com/v1"},
        {"model": "claude-opus-4-8", "provider": "anthropic", "base_url": "https://api.anthropic.com"},
        {"model": "gpt-6-astra", "provider": "openai", "base_url": "https://proxy.example/v1"},
    ]}),
    ("models.context_length", {"profile_home": "{home}", "model": "claude-sonnet-4-5", "provider": "anthropic"}),
    ("models.parse_switch_args", {"args": "reset"}),
    ("models.estimate_tokens", {"messages": [{"role": "user", "content": "hello world"}]}),
    ("aux.tasks", {"profile_home": "{home}"}),
    ("text.image_mode", {"profile_home": "{home}", "provider": "anthropic", "model": "claude-sonnet-4-5"}),
    # TAL-906: identifiers go silent; prose, dates, emails, and ratios stay as written.
    # TAL-3242: a profile without a documents environment exports Markdown only.
    ("report_export.preflight", {"profile_home": "{home}"}),
    ("report_export.plan", {"profile_home": "{home}", "report": "{home}/reports/brief.md", "base_dir": "{home}/reports", "formats": ["md", "docx", "pdf"]}),
    ("report_export.export", {"profile_home": "{home}", "report": "{home}/reports/brief.md", "base_dir": "{home}/reports", "formats": ["md"], "out_dir": "{home}/reports/brief-export"}),
    ("text.spoken", {"text": "Saved peyton-sample-20260922.wav to /tmp/out/9f2c1e7a-3b4d-4c2e-8f1a-0b9e2d7c6a51.json, see https://example.com/a/b?x=1 and commit 4bf46b7c8."}),
    ("text.spoken", {"text": "Meet Ana on 2026-10-14 at ana@example.com; the ratio is 3:2, a well-known plan."}),
    # TAL-3113: real 2x2 HEIC and AVIF samples; the first entry is FakeSidecar's default PNG transcode result.
    ("text.transcode_heif", {"data_base64": "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAXxtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABoAABAAAAAAAAADMAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA/GlwcnAAAADcaXBjbwAAAHVodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQApQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbqrprm4CGgwIAAAAyAAAADAIRiAAEABkQBwXPBiQAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAAChjbGFwAAAAAgAAAAEAAAACAAAAAf///8IAAAAC////wgAAAAIAAAAQcGl4aQAAAAADCAgIAAAAGGlwbWEAAAAAAAAAAQABBYECAwWEAAAAO21kYXQAAAAvKAGvEyFkY0D4EPdn/9/8l/15/P6fsenOyEdAwNIggJtASJNdUAsWEICHdqVW3Pg=", "source_mime": "image/heic"}),
    ("text.transcode_heif", {"data_base64": "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAKQAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAAgAAAAIAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAMW1kYXQSAAoIGAA2iAhoNCAyGxTHh4ZlAgggnlAAAABIWtlc1jIL0ApdGXa3gA==", "source_mime": "image/avif"}),
    ("memory.check", {"profile_home": "{home}", "target": "memory", "content": "User prefers tabs\n§\nDeploy box is 10.0.0.5"}),
    ("memory.check", {"profile_home": "{home}", "target": "user", "content": "x" * 1400}),
    # TAL-784: a save over a USER.md that does not exist yet (the SHA-256 of no bytes).
    ("memory.write", {"profile_home": "{home}", "section": "user", "base": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "content": "User prefers tabs"}),
    # The same base again is stale now that USER.md exists: refused, not written.
    ("memory.write", {"profile_home": "{home}", "section": "user", "base": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "content": "Stale save"}),
    ("process.drain", {"profile_home": "{home}"}),
    ("process.stop", {"profile_home": "{home}", "session_id": "webui-fixture", "process_id": "proc_fixture_missing"}),
    ("process.format_notification", {"event": {"type": "completion", "session_id": "proc_1", "command": "ls", "exit_code": 0, "output": "ok"}}),
    ("process.format_notification", {"event": {"type": "heartbeat", "session_id": "proc_1", "command": "npm test", "seq": 1, "interval": 60, "elapsed": 61, "output": "test passed", "started_at": 10}}),
    ("process.recover", {"base_home": "{home}"}),
    ("process.requeue", {"events": []}),
    ("process.mark_consumed", {"process_id": "proc_1"}),
    ("process.consumed", {"process_ids": ["proc_1", "proc_2"]}),
    ("process.claim_delivery", {"profile_home": "{home}", "event": {"type": "async_delegation", "delegation_id": "deleg_fixture", "task_failure_notice": True}, "consumer": "webui"}),
    ("process.complete_delivery", {"profile_home": "{home}", "event": {"type": "async_delegation", "delegation_id": "deleg_fixture"}, "claim_id": ""}),
    ("process.release_delivery", {"profile_home": "{home}", "event": {"type": "async_delegation", "delegation_id": "deleg_fixture"}, "claim_id": ""}),
    ("process.defer_delivery", {"profile_home": "{home}", "event": {"type": "async_delegation", "delegation_id": "deleg_fixture"}, "claim_id": ""}),
    ("process.background_list", {"profile_home": "{home}", "session_ids": ["webui-fixture"]}),
    ("process.delegation_result", {"profile_home": "{home}", "session_id": "webui-fixture", "delegation_id": "deleg_fixture"}),
    ("process.delegation_status", {"profile_home": "{home}", "session_id": "webui-fixture"}),
    # TAL-806: test_namespaces seeds a synthetic plugin that declares settings before this; last, so no earlier fixture sees its config write.
    ("plugins.settings", {"profile_home": "{home}"}),
    ("plugins.settings_save", {"profile_home": "{home}", "key": "fake-settings", "values": {"limit": 9, "mode": "careful"}}),
    ("plugins.oauth_status", {"profile_home": "{home}"}),
    ("plugins.idle_tasks", {"profile_home": "{home}"}),
]

# Methods deliberately not exercised here: they need credentials, the
# network, a running gateway, or a real audio file.
# TTS registration, profile scope and bounded audio are covered by test_tts and the installed-Agent probe, without live synthesis.
# plugins.update needs an owned Git install and newer Agent APIs; test_plugin_updates covers its registered handler and scan transaction.
# So does plugins.update_all, with plugins.auto_update and its set; their rows and refusals depend on the installed Agent.
# plugins.catalog/install use the pinned local Git fixture in test_plugin_catalog, including typed replies and native publication.
UNEXERCISED = {"plugins.catalog", "plugins.install", "plugins.update", "plugins.update_all", "plugins.auto_update", "plugins.auto_update_set", "models.selection_warnings", "runtime.agent_mutation", "runtime.sync_dependencies", "runtime.handshake",
               "oauth.start", "oauth.poll", "oauth.cancel", "oauth.submit_redirect", "plugins.oauth_logout", "aux.complete", "tts.synthesize", "stt.transcribe", "stt.stream", "stt.stream_audio", "display.view", "display.lease.acquire", "display.lease.release", "gateway.control", "gateway.restart", "cron.run",
               "worktree.create", "worktree.retain", "chat.start", "chat.interrupt", "chat.steer", "chat.steer_withdraw", "chat.steer_now", "chat.turn_rows", "chat.evict_agent", "chat.commit_memory", "chat.refine", "chat.compress", "chat.compress_finalize", "approval.respond", "approval.pending", "approval.set_yolo", "clarify.respond", "config.set"}

# ElevenLabs voice search needs a key and the network; test_tts_voice and the installed-Agent check cover it.
UNEXERCISED.add("tts.voices")
# The dialogue stream needs a key and a websocket; test_tts_dialogue and its installed-Agent check cover it.
UNEXERCISED.update({"tts.dialogue_stream", "tts.dialogue_push"})
# Enabling a plugin is covered with synthetic profile fixtures by test_dashboard_plugins.py and test_dashboard_host_compat.py.
UNEXERCISED.add("plugins.dashboard_toggle")
# Turning a plugin on and off is covered with a synthetic profile plugin by test_plugin_set_enabled.py.
UNEXERCISED.add("plugins.set_enabled")
# A plugin MCP server write needs a portable package and its stdio child; test_mcp_package_policy.py covers it on two
# disposable profiles, and the hand-written fixture is that probe's answer (TAL-2932).
UNEXERCISED.add("mcp.package_set")
# Pausing an idle task needs a seeded task state; test_plugin_idle_tasks.py covers it with synthetic profiles.
UNEXERCISED.add("plugins.idle_task_set_paused")

# An Agent-home backup runs the native CLI; test_agent_backup.py covers it on a disposable root (TAL-2661).
UNEXERCISED.update({"backup.create", "backup.restore", "backup.restore_available"})

# A replay case sends a provider request; test_skill_replay.py covers it with a fake transport.
UNEXERCISED.add("skills.replay_case")

# Delegation edits are covered by the disposable native configuration contract test.
UNEXERCISED.update({"aux.delegation", "aux.delegation_backend", "aux.delegation_routes"})

# TAL-2655: the static fallback check's verdicts, pool and plugin invariants are owned by test_fallback_check.py;
# its hand-written fixture (a profile with no chain) lets the replay sidecar and FakeSidecar answer Settings › Models.
UNEXERCISED.add("providers.fallback_check")

# TAL-2681: banked Codex resets need a signed-in ChatGPT account and spend a real grant; test_usage_reset_credits.py covers both against a
# stand-in Codex backend, and their hand-written fixtures (no Codex account) let the replay sidecar and FakeSidecar answer Insights.
UNEXERCISED.update({"usage.reset_credits", "usage.redeem_reset_credit"})
