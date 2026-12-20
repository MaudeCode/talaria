"""``plugins.media_models`` (TAL-3243): the active image and video generation providers' model catalogs."""
from __future__ import annotations

import logging

log = logging.getLogger(__name__)


def _int(value) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _text(value) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def model_row(raw: dict) -> dict | None:
    """One ``list_models()`` entry as the contract's row; capability fields the Agent omits stay unknown (null)."""
    model_id = _text(raw.get('id'))
    if not model_id:
        return None
    low, high = _int(raw.get('min_duration')), _int(raw.get('max_duration'))
    end_frame = raw.get('supports_end_image')
    motions = raw.get('camera_motions')
    counts = {kind: _int(raw.get(f'max_reference_{kind}')) for kind in ('images', 'videos', 'audios')}
    return {
        'id': model_id,
        'label': _text(raw.get('display')) or model_id,
        'price': _text(raw.get('price')) or _text(raw.get('tier')),
        'durations': {'min': low, 'max': high, 'default': _int(raw.get('default_duration'))} if low is not None and high is not None else None,
        'end_frame': end_frame if isinstance(end_frame, bool) else None,
        'camera_motions': [m for m in motions if isinstance(m, str) and m] if isinstance(motions, (list, tuple)) else [],
        'references': {kind: count or 0 for kind, count in counts.items()} if any(c is not None for c in counts.values()) else None,
    }


def _configured(kind: str, provider: str, raw: list) -> str | None:
    from hermes_cli.config import load_config

    section = (load_config() or {}).get(f'{kind}_gen')
    model = _text(section.get('model')) if isinstance(section, dict) else None
    if model and kind == 'image':
        try:  # Agent v1.0.5+: read the id as the Agent's own picker does (retired FAL ids map to their successors).
            from tools.image_generation_catalog import picker_model_id
            catalog = {entry['id']: entry for entry in raw if isinstance(entry, dict) and isinstance(entry.get('id'), str)}
            model = picker_model_id(model, provider, catalog) or model
        except Exception:  # noqa: BLE001 - older Agent: the id stands as written
            pass
    return model


def _provider_models(kind: str) -> dict | None:
    import importlib

    registry = importlib.import_module(f'agent.{kind}_gen_registry')
    provider = registry.get_active_provider()
    if provider is None:
        return None
    try:
        raw = provider.list_models() or []
        default = provider.default_model()
    except Exception:  # noqa: BLE001 - a provider's catalog failure must not hide the other kind
        log.warning('%s_gen provider %s could not list its models', kind, getattr(provider, 'name', '?'), exc_info=True)
        raw, default = [], None
    rows = [row for entry in raw if isinstance(entry, dict) and (row := model_row(entry))]
    name = str(getattr(provider, 'name', '') or '')
    return {'provider': {'id': name, 'label': _text(getattr(provider, 'display_name', None)) or name},
            'configured': _configured(kind, name, raw), 'default': _text(default), 'models': rows}


def media_models() -> dict:
    from hermes_cli.plugins import discover_plugins

    discover_plugins()  # the providers register from plugins, built-in FAL included
    return {kind: _provider_models(kind) for kind in ('image', 'video')}


def register(registry) -> None:
    @registry.method('plugins.media_models', scoped=True)
    def media_models_(ctx, params: dict) -> dict:
        return media_models()
