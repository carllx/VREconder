#!/usr/bin/env python3
"""
Media compatibility pre-encode check and post-output verification gate.

Provides ffprobe-based media fact extraction, MP4 top-level atom placement
inspection (moov before mdat), pre-encode input validation/warnings, and
fail-closed post-output verification for Safari iOS / VR playback compatibility.
"""

from __future__ import annotations

import json
import logging
import os
import struct
import subprocess
import uuid
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Union

logger = logging.getLogger(__name__)

_ASCII_PRINTABLE = set(range(0x20, 0x7F))
_MAX_ATOM_STEPS = 4096


class MediaGateError(RuntimeError):
    """Raised when a media pre-encode check or post-output gate fails."""


def _clean_tag(tag: Optional[str]) -> str:
    if not tag:
        return ""
    return "".join(ch for ch in str(tag) if ord(ch) in _ASCII_PRINTABLE).strip()


def inspect_moov_placement(path: Union[str, Path]) -> str:
    """Inspect top-level MP4/MOV atoms to determine moov vs mdat ordering.

    Returns:
        'moov_first', 'mdat_first', or 'unknown'.
    """
    file_path = Path(path)
    if not file_path.exists() or not file_path.is_file():
        return "unknown"

    try:
        file_size = file_path.stat().st_size
        if file_size < 8:
            return "unknown"

        moov_offset = -1
        mdat_offset = -1
        offset = 0

        with file_path.open("rb") as fh:
            for _ in range(_MAX_ATOM_STEPS):
                if offset + 8 > file_size:
                    break
                fh.seek(offset)
                header = fh.read(8)
                if len(header) < 8:
                    break

                size, box_type = struct.unpack(">I4s", header)

                if box_type == b"moov" and moov_offset == -1:
                    moov_offset = offset
                elif box_type == b"mdat" and mdat_offset == -1:
                    mdat_offset = offset

                if moov_offset != -1 and mdat_offset != -1:
                    break

                if size == 1:
                    ext = fh.read(8)
                    if len(ext) < 8:
                        break
                    (large_size,) = struct.unpack(">Q", ext)
                    if large_size < 16:
                        break
                    offset += large_size
                elif size == 0:
                    break
                elif size < 8:
                    break
                else:
                    offset += size

        if moov_offset != -1 and (mdat_offset == -1 or moov_offset < mdat_offset):
            return "moov_first"
        if mdat_offset != -1 and (moov_offset == -1 or mdat_offset < moov_offset):
            return "mdat_first"
        return "unknown"
    except OSError:
        return "unknown"


def _run_ffprobe(file_path: Path, ffprobe_path: str = "ffprobe") -> Dict[str, Any]:
    cmd = [
        ffprobe_path,
        "-v",
        "error",
        "-show_format",
        "-show_streams",
        "-show_chapters",
        "-of",
        "json",
        str(file_path),
    ]
    try:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
    except FileNotFoundError as exc:
        raise MediaGateError(f"ffprobe not found: {ffprobe_path}") from exc
    except subprocess.TimeoutExpired as exc:
        raise MediaGateError(f"ffprobe timed out probing: {file_path}") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip()
        raise MediaGateError(f"ffprobe failed for {file_path}: {detail}") from exc

    try:
        return json.loads(result.stdout or "{}")
    except json.JSONDecodeError as exc:
        raise MediaGateError(f"Invalid ffprobe JSON output for {file_path}") from exc


def probe_media_facts(
    path: Union[str, Path],
    ffprobe_path: Optional[str] = None,
) -> Dict[str, Any]:
    """Probe structured media facts using ffprobe and MP4 atom inspection."""
    file_path = Path(path)
    if not file_path.exists() or not file_path.is_file():
        raise MediaGateError(f"Media file does not exist: {file_path}")
    if file_path.stat().st_size <= 0:
        raise MediaGateError(f"Media file is empty: {file_path}")

    raw = _run_ffprobe(file_path, ffprobe_path or "ffprobe")
    streams = raw.get("streams") or []
    chapters = raw.get("chapters") or []

    video_streams: List[Dict[str, Any]] = []
    audio_streams: List[Dict[str, Any]] = []
    data_streams: List[Dict[str, Any]] = []

    for stream in streams:
        codec_type = (stream.get("codec_type") or "").lower()
        if codec_type == "video":
            video_streams.append(stream)
        elif codec_type == "audio":
            audio_streams.append(stream)
        elif codec_type == "data":
            data_streams.append(stream)

    primary_video = video_streams[0] if video_streams else {}
    moov_placement = inspect_moov_placement(file_path)

    return {
        "path": str(file_path),
        "codec_name": (primary_video.get("codec_name") or "").lower(),
        "codec_tag_string": _clean_tag(primary_video.get("codec_tag_string")),
        "pix_fmt": (primary_video.get("pix_fmt") or "").lower(),
        "width": int(primary_video.get("width") or 0),
        "height": int(primary_video.get("height") or 0),
        "video_streams": video_streams,
        "audio_streams": audio_streams,
        "data_streams": data_streams,
        "chapters": chapters,
        "moov_placement": moov_placement,
        "moov_first": moov_placement == "moov_first",
        "format": raw.get("format") or {},
    }


def _has_bin_data_stream(data_streams: List[Dict[str, Any]]) -> bool:
    for stream in data_streams:
        codec_name = (stream.get("codec_name") or "").lower()
        codec_tag = _clean_tag(stream.get("codec_tag_string")).lower()
        if codec_name == "bin_data" or codec_tag == "bin_data":
            return True
    return False


def pre_encode_check(
    input_path: Union[str, Path],
    ffprobe_path: Optional[str] = None,
) -> Dict[str, Any]:
    """Validate readable A/V streams and warn on Safari-sensitive input traits.

    Does not alter user encoding presets. Fails closed if input is unreadable
    or lacks a valid video stream.
    """
    facts = probe_media_facts(input_path, ffprobe_path=ffprobe_path)

    if not facts["video_streams"] or not facts["codec_name"] or facts["width"] <= 0 or facts["height"] <= 0:
        raise MediaGateError(f"Input lacks a readable video stream: {input_path}")

    warnings: List[str] = []
    has_bin_data = _has_bin_data_stream(facts["data_streams"])
    has_chapters = len(facts["chapters"]) > 0
    is_hev1 = facts["codec_name"] == "hevc" and facts["codec_tag_string"] == "hev1"

    if has_bin_data:
        msg = f"Input contains bin_data stream (may cause Safari audio-only fallback if copied): {input_path}"
        logger.warning(msg)
        warnings.append(msg)

    if has_chapters:
        msg = f"Input contains {len(facts['chapters'])} chapter(s): {input_path}"
        logger.warning(msg)
        warnings.append(msg)

    if is_hev1:
        msg = f"Input HEVC stream uses hev1 tag (requires -tag:v hvc1 for Safari iOS): {input_path}"
        logger.warning(msg)
        warnings.append(msg)

    if not facts["audio_streams"]:
        msg = f"Input has no audio stream: {input_path}"
        logger.info(msg)

    return {
        "ok": True,
        "warnings": warnings,
        "has_bin_data": has_bin_data,
        "has_chapters": has_chapters,
        "is_hev1": is_hev1,
        "facts": facts,
    }


def _paths_refer_to_same_file(target: Path, candidate: Path) -> bool:
    """Return True if target and candidate refer to the same path or file."""
    target_norm = os.path.normcase(str(target.resolve(strict=False)))
    candidate_norm = os.path.normcase(str(candidate.resolve(strict=False)))
    if target_norm == candidate_norm:
        return True
    try:
        if target.exists() and candidate.exists() and os.path.samefile(target, candidate):
            return True
    except OSError:
        pass
    return False


def _safe_remove_rejected_output(
    file_path: Path,
    source_paths: Optional[Iterable[Union[str, Path]]] = None,
    existed_before: Optional[bool] = None,
) -> bool:
    """Safely remove a freshly created rejected output file.

    Refuses to delete if the file existed before this invocation or resolves
    to any provided source path. Returns True if a file was actually removed.
    """
    if existed_before is True:
        logger.warning(
            f"Skipping removal of rejected output (existed_before=True): {file_path}"
        )
        return False

    if source_paths:
        for src in source_paths:
            if src is None:
                continue
            src_path = Path(src)
            if _paths_refer_to_same_file(file_path, src_path):
                logger.warning(
                    f"Skipping removal of rejected output (matches source path {src_path}): {file_path}"
                )
                return False

    if not file_path.exists():
        return False

    try:
        file_path.unlink()
        return True
    except OSError as unlink_err:
        logger.warning(f"Failed to remove rejected output {file_path}: {unlink_err}")
        return False


def prepare_temp_output_path(
    output_path: Union[str, Path],
    allow_overwrite: bool = False,
    source_paths: Optional[Iterable[Union[str, Path]]] = None,
) -> Path:
    """Validate destination safety and return a unique sibling temp path.

    Refuses (raises MediaGateError) BEFORE FFmpeg runs if output_path resolves
    to any source_path or already exists when allow_overwrite is False.
    """
    target = Path(output_path)
    if source_paths:
        for src in source_paths:
            if src is None:
                continue
            src_path = Path(src)
            if _paths_refer_to_same_file(target, src_path):
                raise MediaGateError(
                    f"Refusing output path that matches source path {src_path}: {target}"
                )

    if target.exists() and not allow_overwrite:
        raise MediaGateError(
            f"Refusing to overwrite existing output file: {target}"
        )

    temp_name = f".{target.stem}.vreconder-tmp.{os.getpid()}.{uuid.uuid4().hex[:12]}{target.suffix}"
    return target.parent / temp_name


def publish_verified_output(
    temp_path: Union[str, Path],
    output_path: Union[str, Path],
    allow_overwrite: bool = False,
    source_paths: Optional[Iterable[Union[str, Path]]] = None,
) -> Path:
    """Atomically promote a verified temp output to output_path.

    Refuses (and removes temp_path safely) if output_path matches any
    source_path or already exists when allow_overwrite is False.
    """
    src_temp = Path(temp_path)
    target = Path(output_path)
    protected_paths = list(source_paths or []) + [target]

    if source_paths:
        for src in source_paths:
            if src is None:
                continue
            src_path = Path(src)
            if _paths_refer_to_same_file(target, src_path):
                _safe_remove_rejected_output(
                    src_temp, source_paths=protected_paths, existed_before=False
                )
                raise MediaGateError(
                    f"Refusing to publish output over source path {src_path}: {target}"
                )

    if target.exists() and not allow_overwrite:
        _safe_remove_rejected_output(
            src_temp, source_paths=protected_paths, existed_before=False
        )
        raise MediaGateError(
            f"Refusing to overwrite existing output file: {target}"
        )

    if not src_temp.exists() or src_temp.stat().st_size <= 0:
        raise MediaGateError(f"Verified temp output is missing or empty: {src_temp}")

    try:
        os.replace(src_temp, target)
    except OSError as exc:
        _safe_remove_rejected_output(
            src_temp, source_paths=protected_paths, existed_before=False
        )
        raise MediaGateError(f"Failed to publish verified output to {target}: {exc}") from exc

    return target


def post_output_gate(
    output_path: Union[str, Path],
    require_hvc1: bool = True,
    require_faststart: bool = True,
    require_audio: bool = False,
    allow_bin_data: bool = False,
    ffprobe_path: Optional[str] = None,
    remove_on_failure: bool = False,
    source_paths: Optional[Iterable[Union[str, Path]]] = None,
    existed_before: Optional[bool] = None,
) -> Dict[str, Any]:
    """Fail-closed post-output verification gate for encoded/merged MP4 outputs."""
    file_path = Path(output_path)
    try:
        facts = probe_media_facts(file_path, ffprobe_path=ffprobe_path)
    except MediaGateError:
        if remove_on_failure:
            _safe_remove_rejected_output(
                file_path,
                source_paths=source_paths,
                existed_before=existed_before,
            )
        raise
    errors: List[str] = []

    if not facts["video_streams"] or not facts["codec_name"] or facts["width"] <= 0 or facts["height"] <= 0:
        errors.append("missing valid video stream")

    if require_hvc1 and facts["codec_name"] == "hevc" and facts["codec_tag_string"] != "hvc1":
        errors.append(
            f"HEVC output requires codec_tag_string='hvc1', got '{facts['codec_tag_string']}'"
        )

    if require_faststart and not facts["moov_first"]:
        errors.append(
            f"output requires moov_first (faststart), got '{facts['moov_placement']}'"
        )

    if require_audio and not facts["audio_streams"]:
        errors.append("output missing required audio stream")

    if not allow_bin_data and _has_bin_data_stream(facts["data_streams"]):
        errors.append("output contains unexpected bin_data stream")

    if errors:
        detail = "; ".join(errors)
        if remove_on_failure:
            _safe_remove_rejected_output(
                file_path,
                source_paths=source_paths,
                existed_before=existed_before,
            )
        logger.error(f"Post-output gate failed for {output_path}: {detail}")
        raise MediaGateError(f"Post-output gate failed for {output_path}: {detail}")

    return {"ok": True, "facts": facts}
