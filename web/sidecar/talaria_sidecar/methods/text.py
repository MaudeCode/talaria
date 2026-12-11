"""``text.*``: pure helpers from the Agent that the server must match exactly
(image input routing, HEIF/AVIF transcoding, portal tags, spoken text)."""

from __future__ import annotations

import base64
import binascii
import contextlib
from io import BytesIO
import logging
import threading

from ..agent_speech import agent_speech
from ..errors import Cancelled, InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext

log = logging.getLogger("talaria_sidecar.text")

# Matches Hermes Agent ``hermes_cli/web_routers/files.py`` (TAL-3113): pre-decode
# pixel cap so a tiny file cannot claim a huge canvas, and 2048 px downscale for
# camera-sized shots above 4 MP while screenshots keep every pixel.
_HEIF_MAX_DECODE_PIXELS = 100_000_000
_HEIF_DOWNSCALE_PIXELS = 4_000_000
_HEIF_MAX_EDGE = 2048
_HEIF_MAX_INPUT_BYTES = 32 * 1024 * 1024
_HEIF_MAX_CONCURRENT_DECODES = 1
_HEIF_MAX_IN_FLIGHT = 4
_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_HEIF_SOURCE_MIMES = frozenset({"image/heic", "image/heif", "image/avif"})

_HEIF_STATE_LOCK = threading.Lock()
_HEIF_SLOT_AVAILABLE = threading.Condition(_HEIF_STATE_LOCK)
_heif_in_flight = 0
_heif_decoding = 0


@contextlib.contextmanager
def _heif_decode_slot(ctx: CallContext | None = None):
    """Serialize HEIF/AVIF decodes (1 active, bounded queue) and wake queued waiters immediately on RPC cancel."""
    global _heif_in_flight, _heif_decoding
    if ctx is not None:
        ctx.check_cancelled()
    with _HEIF_SLOT_AVAILABLE:
        if _heif_in_flight >= _HEIF_MAX_IN_FLIGHT:
            raise RpcError("Image conversion is busy; try again in a moment.", condition="heif_transcode_busy")
        _heif_in_flight += 1
        _HEIF_SLOT_AVAILABLE.notify_all()

    acquired = False
    try:
        if ctx is not None:
            def _wake() -> None:
                with _HEIF_SLOT_AVAILABLE:
                    _HEIF_SLOT_AVAILABLE.notify_all()

            ctx.cancel_event.add_waker(_wake)

        with _HEIF_SLOT_AVAILABLE:
            while _heif_decoding >= _HEIF_MAX_CONCURRENT_DECODES:
                if ctx is not None and ctx.cancelled:
                    raise Cancelled()
                _HEIF_SLOT_AVAILABLE.wait()
            if ctx is not None and ctx.cancelled:
                raise Cancelled()
            _heif_decoding += 1
            acquired = True
        yield
    finally:
        with _HEIF_SLOT_AVAILABLE:
            if acquired:
                _heif_decoding -= 1
            _heif_in_flight -= 1
            _HEIF_SLOT_AVAILABLE.notify_all()


def image_mode(*, provider: str, model: str, cfg: dict | None, requested_provider: str) -> dict:
    """``native`` or ``text`` for current-turn image uploads, as the Agent decides it."""
    try:
        from agent.image_routing import decide_image_input_mode
    except Exception:  # noqa: BLE001
        return {"mode": "text", "reason": "image routing unavailable", "supports_vision": None}
    try:
        decision = decide_image_input_mode(provider, model, cfg, requested_provider=requested_provider)
    except Exception as exc:  # noqa: BLE001
        return {"mode": "text", "reason": f"{type(exc).__name__}: {exc}", "supports_vision": None}
    supports_vision = None
    try:
        from agent.image_routing import _lookup_supports_vision

        verdict = _lookup_supports_vision(provider, model, cfg, requested_provider=requested_provider)
        supports_vision = None if verdict is None else bool(verdict)
    except Exception:  # noqa: BLE001
        supports_vision = None
    return {"mode": str(decision or "text"), "reason": "", "supports_vision": supports_vision}


def _profile_config() -> dict | None:
    """The scoped profile's ``config.yaml``; None when the Agent cannot load it."""
    try:
        from hermes_cli.config import load_config

        cfg = load_config()
    except Exception:  # noqa: BLE001
        log.debug("image mode config load failed", exc_info=True)
        return None
    return cfg if isinstance(cfg, dict) else None


def spoken(text: str) -> dict:
    """TAL-906: the Agent's read-aloud script for ``text``."""
    return {"spoken_text": agent_speech("text_normalize").prepare_spoken_text(text)}


def _agent_heif_transcoder():
    try:
        from hermes_cli.web_routers.files import _transcode_heif_to_png
    except Exception:  # noqa: BLE001
        return None
    return _transcode_heif_to_png if callable(_transcode_heif_to_png) else None


def _heif_failure(reason: str, label: str) -> dict:
    if reason == "codec_unavailable":
        error = f"Could not convert {label} image because the required image codec is unavailable; save it as PNG or JPEG first."
    elif reason == "pixel_limit":
        error = f"Could not convert {label} image because its dimensions exceed the 100 MP limit; resize it or save it as PNG or JPEG first."
    else:
        error = f"Could not convert {label} image because the file is corrupt or unsupported; save it as PNG or JPEG first."
    return {"ok": False, "png_base64": None, "reason": reason, "error": error}


def _heif_codecs():
    """Return ``(Image, UnidentifiedImageError, has_pillow_heif, has_avif)`` or ``None`` if Pillow is missing."""
    try:
        from PIL import Image, UnidentifiedImageError, features
    except ImportError:
        return None
    try:
        import pillow_heif

        pillow_heif.register_heif_opener()
        has_pillow_heif = True
    except ImportError:
        has_pillow_heif = False
    has_avif = bool(features.check("avif")) or has_pillow_heif
    return Image, UnidentifiedImageError, has_pillow_heif, has_avif


def _missing_heif_codec(source_mime: str | None, has_pillow_heif: bool, has_avif: bool) -> bool:
    if source_mime == "image/avif":
        return not has_avif
    if source_mime in ("image/heic", "image/heif"):
        return not has_pillow_heif
    return not has_pillow_heif and not has_avif


def _classify_heif_failure(data: bytes, source_mime: str | None, label: str) -> dict:
    codecs = _heif_codecs()
    if codecs is None:
        return _heif_failure("codec_unavailable", label)
    Image, UnidentifiedImageError, has_pillow_heif, has_avif = codecs
    if _missing_heif_codec(source_mime, has_pillow_heif, has_avif):
        return _heif_failure("codec_unavailable", label)
    try:
        with Image.open(BytesIO(data)) as image:
            if image.width * image.height > _HEIF_MAX_DECODE_PIXELS:
                return _heif_failure("pixel_limit", label)
    except Image.DecompressionBombError:
        return _heif_failure("pixel_limit", label)
    except (UnidentifiedImageError, OSError, ValueError):
        return _heif_failure("invalid_image", label)
    return _heif_failure("invalid_image", label)


def transcode_heif(data: bytes, *, source_mime: str | None = None) -> dict:
    """TAL-3113: transcode HEIC/HEIF/AVIF bytes to PNG via Agent helper or equivalent Pillow fallback."""
    label = source_mime or "HEIF/AVIF"
    upstream = _agent_heif_transcoder()
    if upstream is not None:
        try:
            png = upstream(data)
        except Exception as exc:  # noqa: BLE001
            log.info("heif transcode via Agent helper failed: %s", exc)
            png = None
        if isinstance(png, bytes) and png.startswith(_PNG_MAGIC):
            return {"ok": True, "png_base64": base64.b64encode(png).decode("ascii"), "reason": "ok", "error": ""}
        return _classify_heif_failure(data, source_mime, label)

    codecs = _heif_codecs()
    if codecs is None:
        return _heif_failure("codec_unavailable", label)
    Image, UnidentifiedImageError, has_pillow_heif, has_avif = codecs
    if _missing_heif_codec(source_mime, has_pillow_heif, has_avif):
        return _heif_failure("codec_unavailable", label)
    try:
        with Image.open(BytesIO(data)) as image:
            if image.width * image.height > _HEIF_MAX_DECODE_PIXELS:
                return _heif_failure("pixel_limit", label)
            if image.width * image.height > _HEIF_DOWNSCALE_PIXELS:
                image.thumbnail((_HEIF_MAX_EDGE, _HEIF_MAX_EDGE), Image.Resampling.LANCZOS)
            if image.mode not in {"RGB", "RGBA", "L"}:
                image = image.convert("RGBA")
            out = BytesIO()
            image.save(out, format="PNG")
            png = out.getvalue()
    except Image.DecompressionBombError:
        return _heif_failure("pixel_limit", label)
    except UnidentifiedImageError:
        reason = "codec_unavailable" if _missing_heif_codec(source_mime, has_pillow_heif, has_avif) else "invalid_image"
        return _heif_failure(reason, label)
    except (OSError, ValueError) as exc:
        log.info("heif transcode to PNG failed: %s", exc)
        return _heif_failure("invalid_image", label)
    if not png.startswith(_PNG_MAGIC):
        return _heif_failure("invalid_image", label)
    return {"ok": True, "png_base64": base64.b64encode(png).decode("ascii"), "reason": "ok", "error": ""}


def register(registry) -> None:
    @registry.method("text.image_mode")
    def image_mode_(ctx: CallContext, params: dict) -> dict:
        cfg = params.get("cfg") if isinstance(params.get("cfg"), dict) else None
        with scoped_home(profile_home_param(params)):
            # TAL-545: without an explicit cfg the profile's config.yaml decides, so its vision overrides
            # (``agent.image_input_mode``, ``supports_vision``) apply as they do for the Agent's own turn.
            if cfg is None:
                cfg = _profile_config()
            return image_mode(provider=str(params.get("provider") or ""), model=str(params.get("model") or ""), cfg=cfg, requested_provider=str(params.get("requested_provider") or ""))

    @registry.method("text.spoken")
    def spoken_(ctx: CallContext, params: dict) -> dict:
        return spoken(str(params.get("text") or ""))

    @registry.method("text.transcode_heif")
    def transcode_heif_(ctx: CallContext, params: dict) -> dict:
        data_b64 = params.get("data_base64")
        if not isinstance(data_b64, str) or not data_b64:
            raise InvalidParams("data_base64 is required")
        try:
            raw = base64.b64decode(data_b64, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise InvalidParams("data_base64 must be valid base64") from exc
        if not raw:
            raise InvalidParams("data_base64 must not be empty")
        if len(raw) > _HEIF_MAX_INPUT_BYTES:
            raise InvalidParams("image exceeds maximum transcode size")
        source_mime = params.get("source_mime")
        if source_mime is not None:
            if not isinstance(source_mime, str) or source_mime not in _HEIF_SOURCE_MIMES:
                raise InvalidParams("source_mime must be image/heic, image/heif, or image/avif")
        with _heif_decode_slot(ctx):
            result = transcode_heif(raw, source_mime=source_mime)
        ctx.check_cancelled()
        return result
