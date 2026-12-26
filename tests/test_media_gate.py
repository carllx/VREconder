#!/usr/bin/env python3
"""Unit tests for src/utils/media_gate.py."""

import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from src.utils.media_gate import (  # noqa: E402
    MediaGateError,
    inspect_moov_placement,
    post_output_gate,
    pre_encode_check,
    probe_media_facts,
)


def _atom(box_type: bytes, payload: bytes = b"") -> bytes:
    size = 8 + len(payload)
    return struct.pack(">I4s", size, box_type) + payload


def _atom_64(box_type: bytes, payload: bytes = b"") -> bytes:
    size = 16 + len(payload)
    return struct.pack(">I4sQ", 1, box_type, size) + payload


def _ffprobe_stdout(
    codec_name: str = "hevc",
    codec_tag_string: str = "hvc1",
    pix_fmt: str = "yuv420p",
    width: int = 4096,
    height: int = 2048,
    has_audio: bool = True,
    has_bin_data: bool = False,
    chapters_count: int = 0,
    include_video: bool = True,
) -> str:
    streams = []
    if include_video:
        streams.append(
            {
                "index": 0,
                "codec_type": "video",
                "codec_name": codec_name,
                "codec_tag_string": codec_tag_string,
                "pix_fmt": pix_fmt,
                "width": width,
                "height": height,
            }
        )
    if has_audio:
        streams.append(
            {
                "index": 1,
                "codec_type": "audio",
                "codec_name": "aac",
                "codec_tag_string": "mp4a",
            }
        )
    if has_bin_data:
        streams.append(
            {
                "index": 2,
                "codec_type": "data",
                "codec_name": "bin_data",
                "codec_tag_string": "text",
            }
        )
    chapters = [{"id": i} for i in range(chapters_count)]
    return json.dumps({"streams": streams, "chapters": chapters, "format": {"format_name": "mov,mp4"}})


class TestMediaGate(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)

    def tearDown(self):
        self.tmpdir.cleanup()

    def _write_mp4(self, name: str, moov_first: bool = True, use_64bit: bool = False) -> Path:
        path = self.root / name
        ftyp = _atom(b"ftyp", b"isom\x00\x00\x02\x00isom")
        moov = _atom(b"moov", b"\x00" * 16)
        mdat = _atom_64(b"mdat", b"\x00" * 32) if use_64bit else _atom(b"mdat", b"\x00" * 32)
        data = ftyp + (moov + mdat if moov_first else mdat + moov)
        path.write_bytes(data)
        return path

    def test_inspect_moov_placement(self):
        faststart_file = self._write_mp4("fast.mp4", moov_first=True)
        slowstart_file = self._write_mp4("slow.mp4", moov_first=False)
        slowstart_64 = self._write_mp4("slow64.mp4", moov_first=False, use_64bit=True)
        unknown_file = self.root / "empty.bin"
        unknown_file.write_bytes(b"notmp4")

        self.assertEqual(inspect_moov_placement(faststart_file), "moov_first")
        self.assertEqual(inspect_moov_placement(slowstart_file), "mdat_first")
        self.assertEqual(inspect_moov_placement(slowstart_64), "mdat_first")
        self.assertEqual(inspect_moov_placement(unknown_file), "unknown")

    @patch("src.utils.media_gate.subprocess.run")
    def test_probe_media_facts_structure(self, mock_run):
        mp4 = self._write_mp4("ok.mp4", moov_first=True)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(
                codec_name="hevc",
                codec_tag_string="hvc1",
                pix_fmt="yuv420p",
                width=4096,
                height=2048,
                has_audio=True,
                has_bin_data=False,
                chapters_count=1,
            ),
            returncode=0,
        )

        facts = probe_media_facts(mp4)
        self.assertEqual(facts["codec_name"], "hevc")
        self.assertEqual(facts["codec_tag_string"], "hvc1")
        self.assertEqual(facts["pix_fmt"], "yuv420p")
        self.assertEqual(facts["width"], 4096)
        self.assertEqual(facts["height"], 2048)
        self.assertEqual(len(facts["audio_streams"]), 1)
        self.assertEqual(len(facts["data_streams"]), 0)
        self.assertEqual(len(facts["chapters"]), 1)
        self.assertTrue(facts["moov_first"])

    @patch("src.utils.media_gate.subprocess.run")
    def test_pre_encode_check_warns_without_failing_valid_input(self, mock_run):
        mp4 = self._write_mp4("hev1_chaptered.mp4", moov_first=False)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(
                codec_name="hevc",
                codec_tag_string="hev1",
                has_bin_data=True,
                chapters_count=3,
            ),
            returncode=0,
        )

        report = pre_encode_check(mp4)
        self.assertTrue(report["ok"])
        self.assertTrue(report["has_bin_data"])
        self.assertTrue(report["has_chapters"])
        self.assertTrue(report["is_hev1"])
        self.assertEqual(len(report["warnings"]), 3)

    @patch("src.utils.media_gate.subprocess.run")
    def test_pre_encode_check_fails_missing_video_stream(self, mock_run):
        mp4 = self._write_mp4("audio_only.mp4", moov_first=True)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(include_video=False, has_audio=True),
            returncode=0,
        )

        with self.assertRaises(MediaGateError):
            pre_encode_check(mp4)

    @patch("src.utils.media_gate.subprocess.run")
    def test_post_output_gate_passes_hvc1_moov_first(self, mock_run):
        mp4 = self._write_mp4("valid_hvc1.mp4", moov_first=True)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(codec_name="hevc", codec_tag_string="hvc1", has_audio=True),
            returncode=0,
        )

        res = post_output_gate(mp4, require_hvc1=True, require_faststart=True, require_audio=True)
        self.assertTrue(res["ok"])
        self.assertEqual(res["facts"]["codec_tag_string"], "hvc1")
        self.assertTrue(res["facts"]["moov_first"])

    @patch("src.utils.media_gate.subprocess.run")
    def test_post_output_gate_rejects_hev1(self, mock_run):
        mp4 = self._write_mp4("bad_hev1.mp4", moov_first=True)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(codec_name="hevc", codec_tag_string="hev1"),
            returncode=0,
        )

        with self.assertRaises(MediaGateError) as ctx:
            post_output_gate(mp4, require_hvc1=True, require_faststart=True)
        self.assertIn("hvc1", str(ctx.exception))

    @patch("src.utils.media_gate.subprocess.run")
    def test_post_output_gate_rejects_mdat_first(self, mock_run):
        mp4 = self._write_mp4("bad_mdat_first.mp4", moov_first=False)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(codec_name="hevc", codec_tag_string="hvc1"),
            returncode=0,
        )

        with self.assertRaises(MediaGateError) as ctx:
            post_output_gate(mp4, require_hvc1=True, require_faststart=True)
        self.assertIn("moov_first", str(ctx.exception))

    @patch("src.utils.media_gate.subprocess.run")
    def test_post_output_gate_rejects_unexpected_bin_data(self, mock_run):
        mp4 = self._write_mp4("bad_bindata.mp4", moov_first=True)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(codec_name="hevc", codec_tag_string="hvc1", has_bin_data=True),
            returncode=0,
        )

        with self.assertRaises(MediaGateError) as ctx:
            post_output_gate(mp4, require_hvc1=True, require_faststart=True)
        self.assertIn("bin_data", str(ctx.exception))
        self.assertTrue(mp4.exists())

    @patch("src.utils.media_gate.subprocess.run")
    def test_post_output_gate_remove_on_failure_blocks_bad_output_release(self, mock_run):
        for name, moov_first, tag, bin_data in [
            ("drop_hev1.mp4", True, "hev1", False),
            ("drop_mdat.mp4", False, "hvc1", False),
            ("drop_bindata.mp4", True, "hvc1", True),
        ]:
            mp4 = self._write_mp4(name, moov_first=moov_first)
            mock_run.return_value = MagicMock(
                stdout=_ffprobe_stdout(codec_name="hevc", codec_tag_string=tag, has_bin_data=bin_data),
                returncode=0,
            )
            with self.assertRaises(MediaGateError):
                post_output_gate(
                    mp4,
                    require_hvc1=True,
                    require_faststart=True,
                    remove_on_failure=True,
                )
            self.assertFalse(mp4.exists(), f"Failed output {name} must be removed when remove_on_failure=True")

    @patch("src.utils.media_gate.subprocess.run")
    def test_post_output_gate_never_removes_source_path(self, mock_run):
        source = self._write_mp4("source_hev1.mp4", moov_first=True)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(codec_name="hevc", codec_tag_string="hev1"),
            returncode=0,
        )

        with self.assertLogs("src.utils.media_gate", level="WARNING") as logs:
            with self.assertRaises(MediaGateError):
                post_output_gate(
                    source,
                    require_hvc1=True,
                    require_faststart=True,
                    remove_on_failure=True,
                    source_paths=[source],
                    existed_before=False,
                )
        self.assertTrue(source.exists(), "Source media must NEVER be deleted on gate failure")
        self.assertTrue(any("matches source path" in msg for msg in logs.output))

    @patch("src.utils.media_gate.subprocess.run")
    def test_post_output_gate_never_removes_preexisting_output(self, mock_run):
        existing = self._write_mp4("existing_bad.mp4", moov_first=False)
        source = self._write_mp4("original_source.mp4", moov_first=True)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(codec_name="hevc", codec_tag_string="hvc1"),
            returncode=0,
        )

        with self.assertLogs("src.utils.media_gate", level="WARNING") as logs:
            with self.assertRaises(MediaGateError):
                post_output_gate(
                    existing,
                    require_hvc1=True,
                    require_faststart=True,
                    remove_on_failure=True,
                    source_paths=[source],
                    existed_before=True,
                )
        self.assertTrue(existing.exists(), "Pre-existing output must NEVER be deleted on gate failure")
        self.assertTrue(source.exists())
        self.assertTrue(any("existed_before=True" in msg for msg in logs.output))

    @patch("src.utils.media_gate.subprocess.run")
    def test_post_output_gate_removes_freshly_created_bad_output(self, mock_run):
        source = self._write_mp4("orig.mp4", moov_first=True)
        fresh = self._write_mp4("fresh_bad.mp4", moov_first=False)
        mock_run.return_value = MagicMock(
            stdout=_ffprobe_stdout(codec_name="hevc", codec_tag_string="hvc1"),
            returncode=0,
        )

        with self.assertRaises(MediaGateError):
            post_output_gate(
                fresh,
                require_hvc1=True,
                require_faststart=True,
                remove_on_failure=True,
                source_paths=[source],
                existed_before=False,
            )
        self.assertFalse(fresh.exists(), "Freshly created bad output should be deleted on failure")
        self.assertTrue(source.exists())

    def test_post_output_gate_missing_file_with_remove_on_failure(self):
        missing = self.root / "does_not_exist.mp4"
        with self.assertRaises(MediaGateError):
            post_output_gate(
                missing,
                require_hvc1=True,
                require_faststart=True,
                remove_on_failure=True,
                source_paths=[missing],
                existed_before=False,
            )
        self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
