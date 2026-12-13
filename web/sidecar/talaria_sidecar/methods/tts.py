"""``tts.synthesize``: bounded audio through the Agent's own speech providers."""
from __future__ import annotations

import base64
import contextvars
import functools
import json
import math
import re
import tempfile
import threading
from pathlib import Path

from ..agent_speech import agent_speech
from ..errors import InvalidParams, RpcError
from ..home import profile_home_param, scoped_home
from ..rpc import CallContext

MAX_AUDIO_BYTES = 8 * 1024 * 1024

# Approved exception to Agent-only speech policy (TAL-2262): for Edge, the sidecar picks the voice from
# the spoken language; the Agent still owns synthesis, chunking, speed, credentials and audio.
_LANGUAGE_WORDS = {
    'it': frozenset({'il', 'lo', 'la', 'gli', 'le', 'un', 'una', 'di', 'che', 'non', 'per', 'con', 'sono',
                     'questo', 'questa', 'anche', 'più', 'già', 'perché', 'cosa', 'come', 'quando', 'adesso',
                     'oggi', 'molto', 'così', 'ma'}),
    'en': frozenset({'the', 'and', 'is', 'are', 'you', 'for', 'with', 'this', 'that', 'not', 'have', 'what',
                     'when', 'there', 'from', 'would', 'should', 'about', 'can', 'will', 'your', 'but', 'just',
                     'very'}),
    # Neighbours that share Italian's articles and accents only veto: a tie or lead abstains, keeping the voice.
    'fr': frozenset({'le', 'la', 'les', 'un', 'une', 'des', 'du', 'est', 'et', 'pour', 'pas', 'que', 'qui', 'dans',
                     'sur', 'avec', 'ce', 'cette', 'sont', 'mais', 'nous', 'vous', 'je', 'il', 'au', 'aux', 'ne'}),
    'es': frozenset({'el', 'la', 'los', 'las', 'un', 'una', 'de', 'del', 'es', 'y', 'por', 'para', 'que', 'en',
                     'con', 'se', 'su', 'pero', 'muy', 'este', 'esta', 'son', 'como', 'cuando', 'lo', 'al'}),
    'pt': frozenset({'os', 'um', 'uma', 'de', 'da', 'do', 'das', 'dos', 'com', 'para', 'que',
                     'em', 'na', 'no', 'se', 'por', 'mais', 'mas', 'muito', 'este', 'esta', 'quando'}),
    'de': frozenset({'der', 'die', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'mit', 'für', 'auf', 'ich', 'sie',
                     'es', 'den', 'dem', 'zu', 'auch', 'aber', 'sehr', 'wenn'}),
}
# Italian accents end a word (città, è, perché); these letters or placements belong to the neighbours.
_LANGUAGE_LETTERS = {'it': re.compile(r'[àèéìòù]$'), 'fr': re.compile(r'[âêîôûçëïœ]|[éè].'),
                     'es': re.compile(r'[áíóúñ]'), 'pt': re.compile(r'[ãõ]'), 'de': re.compile(r'[äöüß]')}
_LANGUAGE_VOICES = {'en': 'en-US-AvaNeural', 'it': 'it-IT-ElsaNeural'}
# Reviewed upstream Hermes WebUI Edge allowlist; a configured per-language voice must be one of these.
_EDGE_VOICES = frozenset({
    'zh-CN-XiaoxiaoNeural', 'zh-CN-XiaoyiNeural', 'zh-CN-YunxiNeural', 'zh-CN-YunjianNeural',
    'zh-CN-YunyangNeural', 'en-US-AriaNeural', 'en-US-GuyNeural', 'en-US-AvaNeural', 'en-US-EmmaNeural',
    'en-US-JennyNeural', 'en-GB-SoniaNeural', 'en-US-AndrewMultilingualNeural', 'en-US-AvaMultilingualNeural',
    'en-US-BrianMultilingualNeural', 'en-US-EmmaMultilingualNeural', 'it-IT-ElsaNeural', 'it-IT-DiegoNeural',
    'it-IT-IsabellaNeural', 'it-IT-GiuseppeMultilingualNeural', 'fr-CA-AntoineNeural', 'fr-CA-JeanNeural',
    'fr-CA-SylvieNeural', 'fr-CA-ThierryNeural', 'fr-FR-DeniseNeural', 'fr-FR-EloiseNeural',
    'fr-FR-HenriNeural', 'fr-FR-RemyMultilingualNeural', 'fr-FR-VivienneMultilingualNeural',
    'id-ID-GadisNeural'})
# This request's Edge voice and whether the Agent's config loader applied it.
_edge_voice: contextvars.ContextVar[dict | None] = contextvars.ContextVar('talaria_tts_edge_voice', default=None)
_install_lock = threading.Lock()
# TAL-3085: provider refusals no retry fixes, read from the provider's own error text, with the fixed message the server
# logs instead of it (clients get the server's own wording). The quota comes first: ElevenLabs answers it with HTTP 401 too.
# Agent v1.0.3 keeps only ElevenLabs' message (TAL-3179), so its quota wording counts beside the older status token.
_REFUSALS = (
    ('tts_quota_exceeded', re.compile(r'quota[_ ]exceeded|insufficient[_ ](?:credits|quota)|exceeds your quota'
                                      r'|credits remaining', re.I),
     'Speech provider quota exceeded'),
    ('tts_auth_failed', re.compile(r'invalid[_ ]api[_ ]key|authentication[_ ]required|unauthori[sz]ed|\bHTTP 40[13]\b'
                                   r'|status_code: 40[13]\b', re.I),
     'Speech provider rejected the credentials'),
)


def failure(detail: str, message: str | None = None) -> RpcError:
    """A failed synthesis as the server sees it (TAL-3085): a refusal no retry fixes by its condition and a fixed
    message, so the provider's own payload stays here; anything else ``tts_failed`` with ``message`` (default
    ``detail``), which the server only logs."""
    for condition, pattern, refusal in _REFUSALS:
        if pattern.search(detail):
            return RpcError(refusal, condition=condition)
    return RpcError(message or detail, condition='tts_failed')


def _spoken_language(text: str) -> str | None:
    """Stopword/accent vote: three words, two votes and a strict lead over every language, else none."""
    words = re.findall(r'[^\W\d_]+', text.lower())
    if len(words) < 3:
        return None
    votes = {lang: sum(word in vocabulary for word in words) for lang, vocabulary in _LANGUAGE_WORDS.items()}
    for lang, letters in _LANGUAGE_LETTERS.items():
        votes[lang] += sum(bool(letters.search(word)) for word in words)
    winner = max(votes, key=votes.get)
    if (winner in _LANGUAGE_VOICES and votes[winner] >= 2
            and all(count < votes[winner] for lang, count in votes.items() if lang != winner)):
        return winner
    return None


def _language_voice(text: str, config: dict) -> str | None:
    try:  # The Agent's own spoken-text cleaner, exactly as text_to_speech_tool applies it.
        text = agent_speech('text_normalize').prepare_spoken_text(text, max_chars=None)
    except Exception:
        text = text.strip()
    language = _spoken_language(text)
    if language is None:
        return None
    edge = config.get('edge')
    voices = edge.get('voices') if isinstance(edge, dict) else None
    configured = voices.get(language) if isinstance(voices, dict) else None
    if isinstance(configured, str) and '${' not in configured and configured.strip() in _EDGE_VOICES:
        return configured.strip()
    return _LANGUAGE_VOICES[language]


def _install_voice_loader(tts_tool) -> None:
    """Wrap the Agent's config loader once; only a call inside a voice context sees a changed copy."""
    with _install_lock:
        if getattr(tts_tool._load_tts_config, '_talaria_edge_voice', False):
            return
        original = tts_tool._load_tts_config

        @functools.wraps(original)
        def load(*args, **kwargs):
            config = original(*args, **kwargs)
            request = _edge_voice.get()
            if request is None or not isinstance(config, dict):
                return config
            request['applied'] = True
            edge = config.get('edge')
            return {**config, 'edge': {**(edge if isinstance(edge, dict) else {}), 'voice': request['voice']}}

        load._talaria_edge_voice = True
        tts_tool._load_tts_config = load


def synthesize(text: str, provider: str, speed: float | None = None) -> dict:
    from tools import tts_tool

    # `tts.provider` is the Agent's only engine selector; v0.23.2 removed the ignored per-call argument.
    config = tts_tool._load_tts_config()
    configured = tts_tool._get_provider(config)
    if tts_tool._get_provider({'provider': provider}) != configured:
        raise InvalidParams(f'TTS engine {provider} is not this profile\'s configured engine {configured}')
    provider = configured
    if (provider != 'edge' and provider not in tts_tool._BUILTIN_DISPATCH
            and tts_tool._resolve_command_provider_config(provider, config) is None):
        raise InvalidParams(f'unknown TTS provider {provider}')
    voice = _language_voice(text, config) if provider == 'edge' else None
    request = {'voice': voice, 'applied': False}
    if voice is not None:
        _install_voice_loader(tts_tool)
    token = _edge_voice.set(request if voice is not None else None)
    try:
        with tempfile.TemporaryDirectory(prefix='talaria-tts-') as directory:
            root = Path(directory).resolve()
            result = json.loads(tts_tool.text_to_speech_tool(
                text, output_path=str(root / 'speech.mp3'), speed=speed))
            if voice is not None and not request['applied']:
                raise ValueError('Agent speech no longer reads the tts config Talaria uses to select the Edge voice')
            if not isinstance(result, dict) or result.get('success') is not True:
                message = result.get('error') if isinstance(result, dict) else None
                raise ValueError(str(message or 'Agent speech generation failed'))
            paths = result.get('file_paths')
            if not isinstance(paths, list) or not paths:
                raise ValueError('Agent returned no audio files')
            audio = bytearray()
            audio_format = ''
            for raw_path in paths:
                path = Path(raw_path).resolve()
                if not path.is_relative_to(root):
                    raise ValueError('Agent audio escaped the temporary directory')
                suffix = path.suffix.lower().lstrip('.')
                if suffix not in ('mp3', 'wav', 'flac') or (len(paths) > 1 and suffix != 'mp3'):
                    raise ValueError('Agent returned unsupported audio parts')
                audio_format = suffix
                with path.open('rb') as source:
                    part = source.read(MAX_AUDIO_BYTES - len(audio) + 1)
                if not part or len(audio) + len(part) > MAX_AUDIO_BYTES:
                    raise ValueError('Agent audio is empty or exceeds 8 MiB')
                audio.extend(part)
            return {'provider': str(result.get('provider') or provider), 'format': audio_format,
                    'audio_b64': base64.b64encode(audio).decode('ascii')}
    except Exception as error:
        raise failure(str(error)) from error
    finally:
        _edge_voice.reset(token)


def _key_env(provider: str) -> tuple[str | None, tuple[str, ...]]:
    """The provider's ``.env`` name to save and every name that satisfies it, from the Agent's own setup table."""
    try:
        from hermes_cli.setup_tts import _TTS_API_KEY_PROVIDERS
    except ImportError:
        return None, ()
    entry = _TTS_API_KEY_PROVIDERS.get(provider)
    return (entry[1], tuple(entry[0])) if entry else (None, ())


def elevenlabs_key(tts_tool) -> str:
    """The profile's ElevenLabs key through the Agent's resolver, under any name its setup table accepts; '' when none."""
    _, satisfied = _key_env('elevenlabs')
    return next((value for name in satisfied or ('ELEVENLABS_API_KEY',)
                 if (value := tts_tool._resolve_provider_key(name, 'elevenlabs'))), '')


def _provider_labels(tts_tool, config: dict) -> dict:
    """Every engine this profile can speak with, labelled by the Agent: Edge, the built-ins, then configured commands."""
    try:
        from hermes_cli.setup_tts import _TTS_PROVIDER_LABELS as setup_labels
    except ImportError:
        setup_labels = {}
    labels = {'edge': setup_labels.get('edge', 'edge')}
    for name, entry in tts_tool._BUILTIN_DISPATCH.items():
        dispatch_label = entry[1] if isinstance(entry, tuple) and len(entry) > 1 and isinstance(entry[1], str) else name
        labels[name] = setup_labels.get(name, dispatch_label)
    commands = config.get('providers')
    for name in commands if isinstance(commands, dict) else ():
        if name not in labels and tts_tool._resolve_command_provider_config(name, config) is not None:
            labels[name] = name
    return labels


def voice() -> dict:
    """The profile's speaking voice: engine, whether its key resolves (never the key), and ElevenLabs voice and model."""
    from tools import tts_tool

    config = tts_tool._load_tts_config()
    provider = tts_tool._get_provider(config)
    labels = _provider_labels(tts_tool, config)
    labels.setdefault(provider, provider)
    key_env, satisfied = _key_env(provider)
    key_set = any(tts_tool._resolve_provider_key(name, provider) for name in satisfied)
    eleven = config.get('elevenlabs') if provider == 'elevenlabs' else None
    eleven = eleven if isinstance(eleven, dict) else {}
    return {'provider': provider, 'providers': [{'id': key, 'label': label} for key, label in labels.items()],
            'key_env': key_env, 'key_set': key_set,
            'voice_id': str(eleven.get('voice_id') or '').strip() or None,
            'model_id': str(eleven.get('model_id') or '').strip() or None,
            'voice_search_available': provider == 'elevenlabs' and key_set}


def _voice_row(row: dict) -> dict | None:
    voice_id = row.get('voice_id')
    if not isinstance(voice_id, str) or not voice_id.strip():
        return None
    traits = [str(row[key]).replace('_', ' ') for key in ('gender', 'age', 'accent') if row.get(key)]
    preview = row.get('preview_url')
    return {'voice_id': voice_id.strip(), 'name': str(row.get('name') or voice_id).strip(),
            'detail': str(row.get('description') or '').strip() or ' · '.join(traits) or None,
            # The browser plays it directly, so only an https URL is passed on.
            'preview_url': preview if isinstance(preview, str) and preview.startswith('https://') else None}


def voices(find: dict) -> dict:
    """One page of ElevenLabs voices through the Agent's ``search_voices``; refused unless ElevenLabs speaks with a key."""
    from tools import tts_tool

    config = tts_tool._load_tts_config()
    if tts_tool._get_provider(config) != 'elevenlabs':
        raise RpcError('Voice search needs the ElevenLabs speech provider', condition='voice_search_unconfigured')
    key = elevenlabs_key(tts_tool)
    if not key:
        raise RpcError('Set the ElevenLabs API key to search voices', condition='voice_search_unconfigured')
    from tools import tts_elevenlabs_voices

    try:
        result = json.loads(tts_elevenlabs_voices.search_voices(find, config, key))
    except (TypeError, ValueError) as error:
        raise RpcError('ElevenLabs voice search returned an unreadable page', condition='voice_search_failed') from error
    if not isinstance(result, dict) or result.get('success') is not True:
        message = result.get('error') if isinstance(result, dict) else None
        raise RpcError(str(message or 'ElevenLabs voice search failed'), condition='voice_search_failed')
    rows = [row for raw in result.get('voices') or [] if isinstance(raw, dict) and (row := _voice_row(raw))]
    next_page = result.get('next_page')
    return {'voices': rows, 'next_page': str(next_page) if next_page not in (None, '') else None}


_VOICE_FILTERS = ('query', 'gender', 'age', 'accent', 'language', 'page')


def register(registry) -> None:
    @registry.method('tts.voice', scoped=True)
    def voice_(ctx: CallContext, params: dict) -> dict:
        return voice()

    @registry.method('tts.voices')
    def voices_(ctx: CallContext, params: dict) -> dict:
        source = params.get('source')
        if source not in ('account', 'library'):
            raise InvalidParams('source must be account or library')
        find = {'source': source}
        for name in _VOICE_FILTERS:
            value = params.get(name)
            if value is None:
                continue
            if not isinstance(value, str) or len(value) > 200:
                raise InvalidParams(f'{name} must be a string of at most 200 characters')
            if value.strip():
                find[name] = value.strip()
        with scoped_home(profile_home_param(params)):
            return voices(find)

    @registry.method('tts.synthesize')
    def synthesize_(ctx: CallContext, params: dict) -> dict:
        text, provider, speed = params.get('text'), params.get('provider'), params.get('speed')
        if not isinstance(text, str) or not text.strip() or len(text) > 5000:
            raise InvalidParams('text must contain 1 to 5000 characters')
        if not isinstance(provider, str) or not provider.strip():
            raise InvalidParams('provider is required')
        if speed is not None and (isinstance(speed, bool) or not isinstance(speed, (int, float))
                                  or not math.isfinite(speed) or not 0.5 <= speed <= 2):
            raise InvalidParams('speed must be a number from 0.5 to 2')
        with scoped_home(profile_home_param(params)):
            return synthesize(text, provider, speed)
