#!/usr/bin/env python3
"""
Support types, media probing, and performance monitoring helpers for
AdvancedHEVCEncoder.
"""

import json
import logging
import subprocess
import threading
import time
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import List, Optional

import GPUtil
import psutil


class QualityLevel(Enum):
    """Quality levels for encoding."""
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    ULTRA = "ultra"


class HardwareAcceleration(Enum):
    """Hardware acceleration types."""
    CUDA = "cuda"
    QSV = "qsv"
    AMF = "amf"
    NONE = "none"


@dataclass
class VideoInfo:
    """Video information."""
    codec: str
    width: int
    height: int
    frame_rate: float
    video_bitrate: int
    audio_codec: str
    audio_bitrate: int
    color_space: str = "bt709"
    duration: float = 0.0
    file_size: int = 0


@dataclass
class EncodingParameters:
    """Encoding parameters."""
    preset: str
    tune: str
    rc: str
    cq: int
    qmin: int
    qmax: int
    profile: str
    pix_fmt: str
    bframes: int
    rc_lookahead: int
    spatial_aq: int
    temporal_aq: int
    aq_strength: int
    multipass: int
    flags: str
    g: int
    level: str
    movflags: str
    metadata: str
    scale: Optional[str] = None


@dataclass
class PerformanceMetrics:
    """Performance monitoring metrics."""
    timestamp: float
    cpu_percent: float
    memory_percent: float
    gpu_utilization: Optional[float] = None
    gpu_memory_used: Optional[int] = None
    gpu_memory_total: Optional[int] = None
    gpu_temperature: Optional[float] = None


def parse_frame_rate(frame_rate_str: str) -> float:
    """Parse frame rate string to float."""
    try:
        if "/" in frame_rate_str:
            num, den = map(int, frame_rate_str.split("/"))
            return num / den if den != 0 else 0
        return float(frame_rate_str)
    except Exception:
        return 0


def probe_video_info_mediainfo(mediainfo_path: str, file_path: Path) -> VideoInfo:
    """Get video info using MediaInfo."""
    cmd = [
        mediainfo_path,
        "--Output=Video;%Format%,%Width%,%Height%,%FrameRate%,%BitRate%,%ColorSpace%",
        str(file_path),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, check=True)
    video_parts = result.stdout.strip().split(",")

    cmd = [
        mediainfo_path,
        "--Output=Audio;%Format%,%BitRate%",
        str(file_path),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, check=True)
    audio_parts = result.stdout.strip().split(",")

    cmd = [
        mediainfo_path,
        "--Output=General;%Duration%",
        str(file_path),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, check=True)
    duration = float(result.stdout.strip() or 0) / 1000

    return VideoInfo(
        codec=video_parts[0],
        width=int(video_parts[1]),
        height=int(video_parts[2]),
        frame_rate=float(video_parts[3]),
        video_bitrate=int(video_parts[4] or 0),
        audio_codec=audio_parts[0],
        audio_bitrate=int(audio_parts[1] or 0),
        color_space=video_parts[5] if len(video_parts) > 5 else "bt709",
        duration=duration,
        file_size=file_path.stat().st_size,
    )


def probe_video_info_ffmpeg(ffmpeg_path: str, file_path: Path) -> VideoInfo:
    """Get video info using FFmpeg/FFprobe JSON output."""
    cmd = [
        ffmpeg_path,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(file_path),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, check=True)
    data = json.loads(result.stdout)

    video_stream = None
    audio_stream = None
    for stream in data.get("streams", []):
        if stream.get("codec_type") == "video":
            video_stream = stream
        elif stream.get("codec_type") == "audio":
            audio_stream = stream

    if not video_stream:
        raise ValueError("No video stream found")

    return VideoInfo(
        codec=video_stream.get("codec_name", "unknown"),
        width=int(video_stream.get("width", 0)),
        height=int(video_stream.get("height", 0)),
        frame_rate=parse_frame_rate(video_stream.get("r_frame_rate", "0/1")),
        video_bitrate=int(data.get("format", {}).get("bit_rate", 0)),
        audio_codec=audio_stream.get("codec_name", "unknown") if audio_stream else "unknown",
        audio_bitrate=int(audio_stream.get("bit_rate", 0)) if audio_stream else 0,
        color_space=video_stream.get("color_space", "bt709"),
        duration=float(data.get("format", {}).get("duration", 0)),
        file_size=file_path.stat().st_size,
    )


class PerformanceMonitor:
    """Background CPU/Memory/GPU performance monitor."""

    def __init__(self, logger: logging.Logger):
        self.logger = logger
        self.active = False
        self.metrics_log: List[PerformanceMetrics] = []

    def start(self, log_file: Optional[Path] = None) -> None:
        self.active = True
        self.metrics_log = []

        def monitor() -> None:
            while self.active:
                try:
                    cpu_percent = psutil.cpu_percent(interval=1)
                    memory_percent = psutil.virtual_memory().percent
                    gpu_utilization = None
                    gpu_memory_used = None
                    gpu_memory_total = None
                    gpu_temperature = None

                    try:
                        gpus = GPUtil.getGPUs()
                        if gpus:
                            gpu = gpus[0]
                            gpu_utilization = gpu.load * 100
                            gpu_memory_used = gpu.memoryUsed
                            gpu_memory_total = gpu.memoryTotal
                            gpu_temperature = gpu.temperature
                    except Exception:
                        pass

                    metrics = PerformanceMetrics(
                        timestamp=time.time(),
                        cpu_percent=cpu_percent,
                        memory_percent=memory_percent,
                        gpu_utilization=gpu_utilization,
                        gpu_memory_used=gpu_memory_used,
                        gpu_memory_total=gpu_memory_total,
                        gpu_temperature=gpu_temperature,
                    )
                    self.metrics_log.append(metrics)

                    if log_file:
                        log_message = (
                            f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
                            f"CPU: {cpu_percent:.1f}%, "
                            f"Memory: {memory_percent:.1f}%"
                        )
                        if gpu_utilization is not None:
                            log_message += (
                                f", GPU: {gpu_utilization:.1f}%, "
                                f"GPU Mem: {gpu_memory_used}MB/{gpu_memory_total}MB, "
                                f"Temp: {gpu_temperature:.1f}°C"
                            )
                        with open(log_file, "a", encoding="utf-8") as f:
                            f.write(log_message + "\n")

                    time.sleep(5)
                except Exception as exc:
                    self.logger.error(f"Performance monitoring error: {exc}")
                    time.sleep(5)

        thread = threading.Thread(target=monitor, daemon=True)
        thread.start()
        self.logger.info("性能监控已启动")

    def stop(self) -> None:
        self.active = False
        self.logger.info("性能监控已停止")
