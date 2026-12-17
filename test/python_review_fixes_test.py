import errno
import io
import json
import ntpath
import os
import stat
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from PIL import Image
import piexif


PYTHON_DIR = Path(__file__).resolve().parents[1] / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

import batch_resume_logic as brl
import process_snapchat_memories as psm
import zip_safety


def _make_jpeg_bytes(size=(20, 10), color=(255, 0, 0), exif_bytes=None):
    buf = io.BytesIO()
    img = Image.new("RGB", size, color)
    save_kwargs = {"format": "JPEG", "quality": 90}
    if exif_bytes is not None:
        save_kwargs["exif"] = exif_bytes
    img.save(buf, **save_kwargs)
    return buf.getvalue()


class PythonReviewFixesTests(unittest.TestCase):
    def setUp(self):
        psm.ABORT_PROCESSING.clear()
        psm.PAUSE_REQUESTED.clear()
        psm.reset_runtime_disk_full_state()

    def tearDown(self):
        psm.ABORT_PROCESSING.clear()
        psm.PAUSE_REQUESTED.clear()
        psm.reset_runtime_disk_full_state()

    # 1. Timestamp ordering + ts_epoch == 0
    def test_finalize_output_timestamps_preserves_mtime_after_exif_write(self):
        target_epoch = 1500000000.0
        with tempfile.TemporaryDirectory() as temp_dir:
            jpg_path = os.path.join(temp_dir, "2017-07-14_02-40-00.jpg")
            Path(jpg_path).write_bytes(_make_jpeg_bytes())

            psm.finalize_output_timestamps(jpg_path, target_epoch, is_video=False)

            st = os.stat(jpg_path)
            self.assertEqual(int(st.st_mtime), int(target_epoch))
            exif = piexif.load(jpg_path)
            self.assertEqual(exif["Exif"][piexif.ExifIFD.DateTimeOriginal], b"2017:07:14 02:40:00")
            self.assertEqual(exif["Exif"][psm._EXIF_OFFSET_TIME_ORIGINAL_TAG], b"+00:00")
            self.assertEqual(exif["Exif"][psm._EXIF_OFFSET_TIME_TAG], b"+00:00")

    def test_finalize_output_timestamps_handles_epoch_zero(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            jpg_path = os.path.join(temp_dir, "1970-01-01_00-00-00.jpg")
            Path(jpg_path).write_bytes(_make_jpeg_bytes())

            psm.finalize_output_timestamps(jpg_path, 0.0, is_video=False)

            exif = piexif.load(jpg_path)
            self.assertEqual(exif["Exif"][piexif.ExifIFD.DateTimeOriginal], b"1970:01:01 00:00:00")

    # 2. Atomic EXIF write, ENOSPC propagation, and dump fallback
    def test_write_jpeg_exif_date_is_atomic_and_propagates_enospc(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            jpg_path = os.path.join(temp_dir, "photo.jpg")
            original_bytes = _make_jpeg_bytes()
            Path(jpg_path).write_bytes(original_bytes)

            def fail_enospc(exif_bytes, src, dst):
                Path(dst).write_bytes(b"partial")
                raise OSError(errno.ENOSPC, "No space left on device")

            with mock.patch.object(psm.piexif, "insert", side_effect=fail_enospc):
                with self.assertRaises(OSError) as ctx:
                    psm.write_jpeg_exif_date(jpg_path, 1600000000.0)
                self.assertEqual(ctx.exception.errno, errno.ENOSPC)

            # Original file untouched and temp cleaned up
            self.assertEqual(Path(jpg_path).read_bytes(), original_bytes)
            self.assertEqual(os.listdir(temp_dir), ["photo.jpg"])

    def test_write_jpeg_exif_date_retries_minimal_exif_on_dump_failure(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            jpg_path = os.path.join(temp_dir, "photo.jpg")
            Path(jpg_path).write_bytes(_make_jpeg_bytes())

            real_dump = piexif.dump
            calls = {"count": 0}

            def flaky_dump(exif_dict):
                calls["count"] += 1
                if calls["count"] == 1:
                    raise ValueError("corrupt MakerNote")
                return real_dump(exif_dict)

            with mock.patch.object(psm.piexif, "dump", side_effect=flaky_dump):
                psm.write_jpeg_exif_date(jpg_path, 1600000000.0)

            self.assertEqual(calls["count"], 2)
            exif = piexif.load(jpg_path)
            self.assertEqual(exif["Exif"][piexif.ExifIFD.DateTimeOriginal], b"2020:09:13 12:26:40")

    # 3. Video metadata flags & .mov/.m4v support + ENOSPC
    def test_stamp_video_creation_time_supports_mov_and_m4v_with_map_and_nostdin(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            for ext in (".mp4", ".mov", ".m4v"):
                vid_path = os.path.join(temp_dir, f"clip{ext}")
                Path(vid_path).write_bytes(b"video-data")

                def fake_ffmpeg(cmd, check, stdout, stderr, timeout=None):
                    self.assertIn("-nostdin", cmd)
                    self.assertIn("-map", cmd)
                    self.assertIn("-map_metadata", cmd)
                    Path(cmd[-1]).write_bytes(b"remuxed-video")

                with mock.patch.object(psm.subprocess, "run", side_effect=fake_ffmpeg):
                    psm.stamp_video_creation_time(vid_path, 1600000000.0)

                self.assertEqual(Path(vid_path).read_bytes(), b"remuxed-video")

    def test_stamp_video_creation_time_propagates_enospc_from_ffmpeg_stderr(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            vid_path = os.path.join(temp_dir, "clip.mp4")
            Path(vid_path).write_bytes(b"video-data")

            def fake_ffmpeg(cmd, check, stdout, stderr, timeout=None):
                raise psm.subprocess.CalledProcessError(1, cmd, stderr=b"av_interleaved_write_frame(): No space left on device")

            with mock.patch.object(psm.subprocess, "run", side_effect=fake_ffmpeg):
                with self.assertRaises(OSError) as ctx:
                    psm.stamp_video_creation_time(vid_path, 1600000000.0)
                self.assertEqual(ctx.exception.errno, errno.ENOSPC)

    # 4. Windows normpath fix in zip_safety via ntpath monkeypatch
    def test_zip_safety_select_json_and_safe_join_work_with_ntpath(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            zip_path = os.path.join(temp_dir, "export.zip")
            with zipfile.ZipFile(zip_path, "w") as zf:
                zf.writestr("mydata/json/memories_history.json", json.dumps({"Saved Media": []}))

            # Patch os.path itself (not posixpath's attribute, since os.path is posixpath on POSIX)
            with mock.patch.object(zip_safety.os, "path", ntpath):
                with zipfile.ZipFile(zip_path, "r") as zf:
                    member = zip_safety.select_memories_history_json_member(zf)
                self.assertEqual(member, "mydata/json/memories_history.json")

            # Verify safe_join works with POSIX and Windows-style relative paths and rejects absolute/traversal
            joined = zip_safety.safe_join(temp_dir, "sub/dir/file.jpg")
            self.assertTrue(joined.endswith(os.path.join("sub", "dir", "file.jpg")))
            joined_bs = zip_safety.safe_join(temp_dir, "sub\\dir\\file.jpg")
            self.assertTrue(joined_bs.endswith(os.path.join("sub", "dir", "file.jpg")))

            with self.assertRaises(ValueError):
                zip_safety.safe_join(temp_dir, "C:\\Windows\\System32\\evil.dll")
            with self.assertRaises(ValueError):
                zip_safety.safe_join(temp_dir, "../escape.jpg")

    def test_safe_extract_enforces_member_count_cap(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            zip_path = os.path.join(temp_dir, "many.zip")
            with zipfile.ZipFile(zip_path, "w") as zf:
                for i in range(5):
                    zf.writestr(f"f_{i}.txt", "x")

            extract_dir = os.path.join(temp_dir, "out")
            os.makedirs(extract_dir)
            with mock.patch.object(zip_safety, "MAX_NESTED_ZIP_MEMBERS", 3):
                with zipfile.ZipFile(zip_path, "r") as zf:
                    with self.assertRaisesRegex(ValueError, "member count"):
                        zip_safety.safe_extract(zf, extract_dir)

    def test_is_zip_file_does_not_raise_unbound_local_on_missing_member(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            zip_path = os.path.join(temp_dir, "empty.zip")
            with zipfile.ZipFile(zip_path, "w") as zf:
                zf.writestr("a.txt", "hello")
            with zipfile.ZipFile(zip_path, "r") as zf:
                # Should return False cleanly, not raise UnboundLocalError
                self.assertFalse(zip_safety.is_zip_file("nonexistent.jpg", zip_file=zf))

    # 5. fast_pass_check consumes matched filenames and matches all extensions
    def test_fast_pass_check_consumes_duplicates_and_matches_png_and_mov(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            # Two memories at the exact same second, only ONE file on disk
            Path(os.path.join(temp_dir, "2023-10-01_14-30-00.png")).write_bytes(b"png-bytes")
            Path(os.path.join(temp_dir, "2023-10-01_14-30-05.mov")).write_bytes(b"mov-bytes")

            memories = [
                {"Date": "2023-10-01 14:30:00 UTC", "Media Type": "Image"},
                {"Date": "2023-10-01 14:30:00 UTC", "Media Type": "Image"},
                {"Date": "2023-10-01 14:30:05 UTC", "Media Type": "Video"},
            ]
            all_exist, existing_count, total_count, existing_indices = psm.fast_pass_check(memories, temp_dir)
            self.assertFalse(all_exist)
            self.assertEqual(total_count, 3)
            self.assertEqual(existing_count, 2)
            self.assertEqual(existing_indices, {0, 2})

    # 6. Overlay compositing honors EXIF orientation
    def test_composite_overlay_image_transposes_exif_orientation(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            main_path = os.path.join(temp_dir, "main.jpg")
            overlay_path = os.path.join(temp_dir, "overlay.png")
            out_path = os.path.join(temp_dir, "out.jpg")

            # Raw 40x20 image with EXIF Orientation=6 (90° CW -> should become 20x40 portrait)
            exif_bytes = piexif.dump({"0th": {piexif.ImageIFD.Orientation: 6}, "Exif": {}, "GPS": {}, "1st": {}, "thumbnail": None})
            Path(main_path).write_bytes(_make_jpeg_bytes(size=(40, 20), exif_bytes=exif_bytes))
            Image.new("RGBA", (20, 40), (0, 255, 0, 128)).save(overlay_path, "PNG")

            psm.composite_overlay_image(main_path, overlay_path, out_path)

            with Image.open(out_path) as result:
                self.assertEqual(result.size, (20, 40))

    # 7. Aborted batch saves batch_completed=False
    def test_aborted_batch_saves_batch_completed_false(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            out_dir = os.path.join(temp_dir, "Processed_Memories_2024-01-01")
            psm.set_config("IN_MEMORY", temp_dir, output_dir=out_dir, output_root=temp_dir)

            saved_calls = []
            real_save = psm.save_batch_progress

            def spy_save(*args, **kwargs):
                saved_calls.append(kwargs.get("batch_completed", True))
                return real_save(*args, **kwargs)

            def aborting_process(memory, index, progress_callback=None, zip_file=None, zip_lock=None):
                psm.ABORT_PROCESSING.set()
                return {
                    "id": f"MEM_{index}",
                    "status": "Error",
                    "reason": "Processing aborted.",
                    "file": None,
                    "date": memory.get("Date"),
                    "download_url": memory.get("Media Download Url"),
                    "media_type": memory.get("Media Type", "Image"),
                }

            memories = [
                {"Date": "2024-01-01 00:00:01 UTC", "Media Type": "Image", "Media Download Url": ""},
                {"Date": "2024-01-01 00:00:02 UTC", "Media Type": "Image", "Media Download Url": ""},
            ]
            with mock.patch.object(psm, "process_memory", side_effect=aborting_process), \
                 mock.patch.object(psm, "save_batch_progress", side_effect=spy_save):
                psm.main(clear_output=False, json_data={"Saved Media": memories})

            self.assertTrue(saved_calls)
            self.assertFalse(saved_calls[-1])
            manifest = psm.load_batch_manifest()
            self.assertEqual(manifest.get("last_completed_batch"), -1)
            self.assertEqual(manifest.get("active_partial_batch"), 0)

    # 8. Privacy redaction + 0o600 permissions
    def test_url_and_report_redaction_and_permissions(self):
        secret_url = "https://alice:s3cr3t@app.snapchat.com/dmd/memories?uid=123&mid=456&X-Amz-Signature=deadbeef&sid=abc#frag"
        redacted_url = psm.redact_url_for_log(secret_url)
        self.assertNotIn("alice", redacted_url)
        self.assertNotIn("s3cr3t", redacted_url)
        self.assertNotIn("deadbeef", redacted_url)
        self.assertNotIn("frag", redacted_url)
        self.assertIn("app.snapchat.com", redacted_url)

        entry = {
            "id": "MEM_0",
            "status": "Error",
            "download_url": secret_url,
            "output_path": "/Users/secretuser/Pictures/Batch_01/2024-01-01_00-00-00.jpg",
            "reason": "Command ['/Users/secretuser/ffmpeg', '-i', '/Users/secretuser/in.mp4'] failed uid=999 X-Amz-Credential=abc",
            "retry_reason": f"Failed fetching {secret_url}",
        }
        redacted = psm.redact_result_for_shareable_report(entry)
        self.assertEqual(redacted["output_path"], "2024-01-01_00-00-00.jpg")
        self.assertNotIn("secretuser", redacted["reason"])
        self.assertNotIn("999", redacted["reason"])
        self.assertNotIn("abc", redacted["reason"])
        self.assertNotIn("s3cr3t", redacted["retry_reason"])
        self.assertNotIn("deadbeef", redacted["retry_reason"])

        with tempfile.TemporaryDirectory() as temp_dir:
            report_path = os.path.join(temp_dir, "detailed_report.json")
            redacted_path = psm.write_detailed_reports(report_path, [entry])
            self.assertTrue(os.path.exists(report_path))
            self.assertTrue(os.path.exists(redacted_path))
            if os.name != "nt":
                mode = stat.S_IMODE(os.stat(report_path).st_mode)
                self.assertEqual(mode, 0o600)

    # 9. Stop-file contract (.dateback_stop_request)
    def test_stop_request_file_cleared_and_polled(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            out_dir = os.path.join(temp_dir, "Processed_Memories")
            os.makedirs(out_dir)
            psm.OUTPUT_DIR = out_dir

            stop_file = psm.get_stop_request_file()
            Path(stop_file).write_text("", encoding="utf-8")
            self.assertTrue(os.path.exists(stop_file))

            # Startup clears stale stop file without setting PAUSE_REQUESTED
            psm.clear_stale_stop_request_file()
            self.assertFalse(os.path.exists(stop_file))
            self.assertFalse(psm.PAUSE_REQUESTED.is_set())

            # Creating stop file during run triggers PAUSE_REQUESTED
            Path(stop_file).write_text("", encoding="utf-8")
            self.assertTrue(psm.check_stop_request_file())
            self.assertTrue(psm.PAUSE_REQUESTED.is_set())
            self.assertFalse(os.path.exists(stop_file))

    # 10. URL hardening & gzip Content-Encoding
    def test_is_allowed_download_url_rejects_userinfo_and_non_443_port(self):
        self.assertTrue(psm.is_allowed_download_url("https://cf-st.sc-cdn.net/d/abc"))
        self.assertTrue(psm.is_allowed_download_url("https://cf-st.sc-cdn.net:443/d/abc"))
        self.assertFalse(psm.is_allowed_download_url("https://user:pass@cf-st.sc-cdn.net/d/abc"))
        self.assertFalse(psm.is_allowed_download_url("https://cf-st.sc-cdn.net:8443/d/abc"))

    def test_stream_download_skips_length_check_when_content_encoding_gzip(self):
        class FakeResp:
            status_code = 200
            headers = {"Content-Length": "5", "Content-Encoding": "gzip", "Content-Type": "image/jpeg"}
            def __enter__(self): return self
            def __exit__(self, *a): pass
            def raise_for_status(self): pass
            def iter_content(self, chunk_size=1024):
                yield b"decompressed-payload-longer-than-5-bytes"

        with tempfile.TemporaryDirectory() as temp_dir:
            dst = os.path.join(temp_dir, "dl.jpg")
            with mock.patch.object(psm, "get_with_validated_redirects", return_value=FakeResp()):
                n = psm.stream_download_to_path("https://cf-st.sc-cdn.net/d/abc", dst)
            self.assertGreater(n, 5)

    # 11. batch_resume_logic numeric sort + ignoring non-numeric Batch_*
    def test_scan_existing_batch_root_sorts_numerically_and_ignores_non_numeric(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            for name in ("Batch_99", "Batch_100", "Batch_backup"):
                d = Path(temp_dir) / name
                d.mkdir()
                (d / "a.jpg").write_bytes(b"x")
            scan = brl.scan_existing_batch_root(temp_dir, batch_size=500)
            self.assertEqual(scan["batch_folders"], ["Batch_99", "Batch_100"])
            self.assertEqual(scan["highest_existing_batch_num"], 99)
            self.assertEqual(scan["next_available_batch"], 100)

    # 12. LGPL-compatible video overlay encoder detection & fallback
    def test_resolve_video_overlay_encoder_args_priority_order(self):
        cases = [
            (" V..... libx264  H.264\n V..... h264_videotoolbox  VT\n", ["-c:v", "libx264", "-pix_fmt", "yuv420p"]),
            (" V..... h264_videotoolbox  VideoToolbox\n V..... mpeg4  MPEG4\n", ["-c:v", "h264_videotoolbox", "-b:v", "6M", "-pix_fmt", "yuv420p"]),
            (" V..... libopenh264  OpenH264\n V..... h264_mf  MF\n", ["-c:v", "libopenh264", "-pix_fmt", "yuv420p"]),
            (" V..... h264_mf  H264 via MediaFoundation\n", ["-c:v", "h264_mf", "-b:v", "6M", "-pix_fmt", "yuv420p"]),
            (" V..... mpeg4  MPEG-4 part 2\n", []),
        ]
        for idx, (stdout_text, expected) in enumerate(cases):
            fake_bin = f"/fake/ffmpeg-{idx}"
            psm._VIDEO_ENCODER_CACHE.pop(fake_bin, None)
            with mock.patch.object(psm.subprocess, "check_output", return_value=stdout_text):
                self.assertEqual(psm.resolve_video_overlay_encoder_args(fake_bin), expected)
            psm._VIDEO_ENCODER_CACHE.pop(fake_bin, None)

    def test_run_video_overlay_ffmpeg_falls_back_when_hardware_encoder_fails(self):
        calls = []

        def fake_run(cmd, check, stdout, stderr, timeout=None):
            calls.append(list(cmd))
            if "-c:v" in cmd:
                raise psm.subprocess.CalledProcessError(1, cmd, stderr=b"videotoolbox unavailable")
            return mock.Mock(returncode=0)

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_out = os.path.join(temp_dir, "out.mp4")
            with mock.patch.object(psm, "resolve_video_overlay_encoder_args", return_value=["-c:v", "h264_videotoolbox", "-b:v", "6M", "-pix_fmt", "yuv420p"]), \
                 mock.patch.object(psm.subprocess, "run", side_effect=fake_run):
                psm.run_video_overlay_ffmpeg("in.mp4", "ov.png", temp_out, ts_epoch=1700000000.0)

        self.assertEqual(len(calls), 2)
        self.assertIn("h264_videotoolbox", calls[0])
        self.assertNotIn("-c:v", calls[1])
        self.assertIn("-metadata", calls[1])


if __name__ == "__main__":
    unittest.main()
