"""Fast unit tests for ``text.transcode_heif`` (TAL-3113): Agent delegation, Pillow fallback, pixel caps, and refusals."""

from __future__ import annotations

import base64
import sys
import types

import pytest

from talaria_sidecar.errors import InvalidParams
from talaria_sidecar.methods import Registry
from talaria_sidecar.methods import text as text_methods
from talaria_sidecar.rpc import CallContext

_PNG_HEADER = b"\x89PNG\r\n\x1a\n"
_SAMPLE_PNG = _PNG_HEADER + b"\x00\x00\x00\rIHDRfake-png-body"
_SAMPLE_HEIC = b"\x00\x00\x00\x1cftypheic\x00\x00\x00\x00mif1heicmiaf"


class _FakeDecompressionBombError(Exception):
    pass


class _FakeUnidentifiedImageError(OSError):
    pass


def _install_fake_pil(
    monkeypatch: pytest.MonkeyPatch,
    *,
    width: int = 300,
    height: int = 200,
    mode: str = "RGB",
    avif_feature: bool = True,
    with_pillow_heif: bool = True,
    open_error: Exception | None = None,
    save_bytes: bytes = _SAMPLE_PNG,
) -> dict:
    """Install minimal synthetic ``PIL`` (and optional ``pillow_heif``) modules for deterministic in-process tests."""
    recorded: dict = {"registered_heif": 0, "thumbnails": [], "converted_modes": [], "saved_formats": [], "decoded": False}

    class _FakeImageInstance:
        def __init__(self) -> None:
            self.width = width
            self.height = height
            self.mode = mode

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def thumbnail(self, size, resample):
            recorded["decoded"] = True
            recorded["thumbnails"].append((size, resample))
            self.width, self.height = size

        def convert(self, target_mode: str):
            recorded["decoded"] = True
            recorded["converted_modes"].append(target_mode)
            self.mode = target_mode
            return self

        def save(self, out, format: str):
            recorded["decoded"] = True
            recorded["saved_formats"].append(format)
            out.write(save_bytes)

    image_mod = types.ModuleType("PIL.Image")
    image_mod.DecompressionBombError = _FakeDecompressionBombError
    image_mod.Resampling = types.SimpleNamespace(LANCZOS="LANCZOS")

    def _open(stream):
        if open_error is not None:
            raise open_error
        return _FakeImageInstance()

    image_mod.open = _open

    features_mod = types.ModuleType("PIL.features")
    features_mod.check = lambda name: avif_feature if name == "avif" else False

    pil_pkg = types.ModuleType("PIL")
    pil_pkg.Image = image_mod
    pil_pkg.UnidentifiedImageError = _FakeUnidentifiedImageError
    pil_pkg.features = features_mod

    monkeypatch.setitem(sys.modules, "PIL", pil_pkg)
    monkeypatch.setitem(sys.modules, "PIL.Image", image_mod)
    monkeypatch.setitem(sys.modules, "PIL.features", features_mod)

    if with_pillow_heif:
        heif_mod = types.ModuleType("pillow_heif")

        def _register() -> None:
            recorded["registered_heif"] += 1

        heif_mod.register_heif_opener = _register
        monkeypatch.setitem(sys.modules, "pillow_heif", heif_mod)
    else:
        monkeypatch.setitem(sys.modules, "pillow_heif", None)

    return recorded


def _clear_upstream(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "hermes_cli.web_routers.files", None)


def test_delegates_to_agent_helper_when_available(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[bytes] = []
    files_mod = types.ModuleType("hermes_cli.web_routers.files")
    files_mod._transcode_heif_to_png = lambda raw: (calls.append(raw), _SAMPLE_PNG)[1]
    monkeypatch.setitem(sys.modules, "hermes_cli", types.ModuleType("hermes_cli"))
    monkeypatch.setitem(sys.modules, "hermes_cli.web_routers", types.ModuleType("hermes_cli.web_routers"))
    monkeypatch.setitem(sys.modules, "hermes_cli.web_routers.files", files_mod)

    result = text_methods.transcode_heif(_SAMPLE_HEIC, source_mime="image/heic")
    assert calls == [_SAMPLE_HEIC]
    assert result == {"ok": True, "png_base64": base64.b64encode(_SAMPLE_PNG).decode("ascii"), "reason": "ok", "error": ""}


def test_agent_helper_none_classifies_missing_codec_and_pixel_limit_and_corrupt(monkeypatch: pytest.MonkeyPatch) -> None:
    files_mod = types.ModuleType("hermes_cli.web_routers.files")
    files_mod._transcode_heif_to_png = lambda _raw: None
    monkeypatch.setitem(sys.modules, "hermes_cli", types.ModuleType("hermes_cli"))
    monkeypatch.setitem(sys.modules, "hermes_cli.web_routers", types.ModuleType("hermes_cli.web_routers"))
    monkeypatch.setitem(sys.modules, "hermes_cli.web_routers.files", files_mod)

    _install_fake_pil(monkeypatch, with_pillow_heif=False, avif_feature=True)
    missing = text_methods.transcode_heif(_SAMPLE_HEIC, source_mime="image/heic")
    assert (missing["ok"], missing["reason"], missing["png_base64"]) == (False, "codec_unavailable", None)

    _install_fake_pil(monkeypatch, width=20_000, height=6_000, with_pillow_heif=True)
    oversized = text_methods.transcode_heif(_SAMPLE_HEIC, source_mime="image/heic")
    assert (oversized["ok"], oversized["reason"]) == (False, "pixel_limit")

    _install_fake_pil(monkeypatch, with_pillow_heif=True, open_error=_FakeUnidentifiedImageError("bad"))
    corrupt = text_methods.transcode_heif(b"not-valid-heic", source_mime="image/heic")
    assert (corrupt["ok"], corrupt["reason"]) == (False, "invalid_image")


def test_fallback_transcodes_heic_and_downscales_only_above_4mp_and_converts_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_upstream(monkeypatch)
    small = _install_fake_pil(monkeypatch, width=300, height=200, mode="RGB", with_pillow_heif=True)
    res_small = text_methods.transcode_heif(_SAMPLE_HEIC, source_mime="image/heic")
    assert res_small["ok"] is True
    assert base64.b64decode(res_small["png_base64"]) == _SAMPLE_PNG
    assert small["registered_heif"] == 1
    assert small["thumbnails"] == []
    assert small["converted_modes"] == []
    assert small["saved_formats"] == ["PNG"]

    large = _install_fake_pil(monkeypatch, width=4000, height=3000, mode="CMYK", with_pillow_heif=True)
    res_large = text_methods.transcode_heif(_SAMPLE_HEIC, source_mime="image/heic")
    assert res_large["ok"] is True
    assert large["thumbnails"] == [((2048, 2048), "LANCZOS")]
    assert large["converted_modes"] == ["RGBA"]


def test_fallback_transcodes_avif_with_native_pillow_even_without_pillow_heif(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_upstream(monkeypatch)
    _install_fake_pil(monkeypatch, width=100, height=100, avif_feature=True, with_pillow_heif=False)
    result = text_methods.transcode_heif(b"\x00\x00\x00\x1cftypavif", source_mime="image/avif")
    assert result["ok"] is True
    assert result["reason"] == "ok"


def test_fallback_refuses_pixel_limit_before_decoding_and_handles_missing_codecs(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_upstream(monkeypatch)
    huge = _install_fake_pil(monkeypatch, width=10_001, height=10_000, with_pillow_heif=True)
    over = text_methods.transcode_heif(_SAMPLE_HEIC, source_mime="image/heic")
    assert (over["ok"], over["reason"]) == (False, "pixel_limit")
    assert huge["decoded"] is False

    _install_fake_pil(monkeypatch, with_pillow_heif=True, open_error=_FakeDecompressionBombError("bomb"))
    bomb = text_methods.transcode_heif(_SAMPLE_HEIC, source_mime="image/heic")
    assert (bomb["ok"], bomb["reason"]) == (False, "pixel_limit")

    _install_fake_pil(monkeypatch, with_pillow_heif=False, avif_feature=False)
    no_avif = text_methods.transcode_heif(b"\x00\x00\x00\x1cftypavif", source_mime="image/avif")
    assert (no_avif["ok"], no_avif["reason"]) == (False, "codec_unavailable")

    monkeypatch.setitem(sys.modules, "PIL", None)
    no_pil = text_methods.transcode_heif(_SAMPLE_HEIC, source_mime="image/heic")
    assert (no_pil["ok"], no_pil["reason"]) == (False, "codec_unavailable")


def test_rpc_handler_validates_params() -> None:
    class _StubRuntime:
        def load(self) -> None:
            return None

        def ensure_current(self) -> None:
            return None

    registry = Registry(_StubRuntime())  # type: ignore[arg-type]
    text_methods.register(registry)
    handler = registry.methods["text.transcode_heif"]
    ctx = CallContext(None, 1, "text.transcode_heif")  # type: ignore[arg-type]

    for bad in (
        {},
        {"data_base64": ""},
        {"data_base64": "!!!not-base64!!!"},
        {"data_base64": base64.b64encode(_SAMPLE_HEIC).decode(), "source_mime": "image/png"},
    ):
        with pytest.raises(InvalidParams):
            handler(ctx, bad)
