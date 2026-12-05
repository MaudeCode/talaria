"""Method registry: one module per RPC namespace (docs/architecture/sidecar-rpc.md)."""

from __future__ import annotations

from typing import Callable

from ..rpc import CallContext, Handler
from ..runtime import AgentRuntime


class Registry:
    def __init__(self, runtime: AgentRuntime):
        self.runtime = runtime
        self.methods: dict[str, Handler] = {}

    def method(self, name: str, *, requires_agent: bool = True) -> Callable[[Callable], Callable]:
        def register(func: Callable) -> Callable:
            def handler(ctx: CallContext, params: dict):
                if requires_agent:
                    self.runtime.load()
                    self.runtime.ensure_current()
                return func(ctx, params)

            self.methods[name] = handler
            return func

        return register


def build_methods(runtime: AgentRuntime) -> dict[str, Handler]:
    registry = Registry(runtime)
    from . import agent_imports, aux, backup, chat, checkpoints, commands, config, connectors, cron, dashboard_plugins, delegation, display, gateway, goals, kanban, mcp, managed_buffers, memory, meshy, oauth, outbound_drafts, plugin_idle_tasks, plugin_oauth, process, profiles, providers, redaction, skills, state_db, stt, tts, tts_dialogue, text, toolsets, usage, worktree, write_approval  # noqa: WPS433
    from . import runtime as runtime_methods

    for module in (redaction, agent_imports, runtime_methods, goals, commands, kanban, state_db, profiles, skills, mcp, stt, tts, tts_dialogue, cron, providers, oauth, plugin_oauth, plugin_idle_tasks, aux, delegation, text, process, usage, gateway, worktree, checkpoints, backup, memory, chat, config, toolsets, write_approval, connectors, dashboard_plugins, outbound_drafts, managed_buffers, meshy, display):
        module.register(registry)
    return registry.methods
