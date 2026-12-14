import io
import random
import struct
import sys
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import renderer_patch
from renderer_roles import compact_helper_js


def _build_embedded_zip_binary(entries, *, prefix=b"HEADER_BYTES_1234", suffix=b"TRAILER_BYTES_5678"):
    """Build a synthetic binary containing a ZIP archive with explicit per-entry compresslevel."""
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, content, level in entries:
            zf.writestr(name, content, compress_type=zipfile.ZIP_DEFLATED, compresslevel=level)
    zip_bytes = archive.getvalue()
    return prefix + zip_bytes + suffix, len(prefix), len(zip_bytes)


class RendererPatchTest(unittest.TestCase):
    def test_compact_helper_js_strips_comments_and_indentation_safely(self):
        sample = (
            "// Leading comment\n"
            "function demo() {\n"
            "    // Indented comment\n"
            "    const url = 'gemini-api://127.0.0.1/models/' + id;\n"
            "\n"
            "    return url;\n"
            "}\n"
        )
        compacted = compact_helper_js(sample)
        self.assertEqual(
            compacted,
            "function demo() {\n"
            "const url = 'gemini-api://127.0.0.1/models/' + id;\n"
            "return url;\n"
            "}",
        )

    def test_patch_renderer_updates_in_place_when_main_fits(self):
        original_main = b"console.log('hello');" * 400
        patched_main = b"console.log('patched');" * 300
        binary, offset, archive_len = _build_embedded_zip_binary([
            ("a.txt", b"hello world" * 100, 6),
            ("main.js", original_main, 1),
            ("z.txt", b"tail entry" * 100, 6),
        ])
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "language_server"
            target.write_bytes(binary)
            with mock.patch.object(renderer_patch, "patch_source", return_value=patched_main.decode("utf-8")):
                result = renderer_patch.patch_renderer(target)
            self.assertEqual(result, patched_main.decode("utf-8"))
            updated = target.read_bytes()
            self.assertEqual(len(updated), len(binary))
            self.assertEqual(updated[:offset], binary[:offset])
            self.assertEqual(updated[offset + archive_len:], binary[offset + archive_len:])
            with zipfile.ZipFile(io.BytesIO(updated[offset:offset + archive_len])) as zf:
                self.assertIsNone(zf.testzip())
                self.assertEqual(zf.read("main.js"), patched_main)
                self.assertEqual(zf.read("a.txt"), b"hello world" * 100)
                self.assertEqual(zf.read("z.txt"), b"tail entry" * 100)

    def test_patch_renderer_repacks_embedded_zip_when_main_exceeds_original_slot(self):
        rng = random.Random(42)
        incompressible_a = bytes(rng.randrange(256) for _ in range(1500)).hex().encode("ascii")
        incompressible_b = bytes(rng.randrange(256) for _ in range(300)).hex().encode("ascii")
        # main.js is already tightly compressed, while sibling.js is loosely compressed (level 1)
        # with varied repeated tokens so level 9 reclaims plenty of space.
        tokens = [f"ident_{i}_{rng.randrange(10000):04d}" for i in range(400)]
        sibling = "\n".join(
            f"function {tokens[i % len(tokens)]}(a,b){{return {tokens[(i * 7 + 3) % len(tokens)]}(a,{i})+b;}}"
            for i in range(2500)
        ).encode("utf-8")
        binary, offset, archive_len = _build_embedded_zip_binary([
            ("main.js", incompressible_a, 9),
            ("sibling.js", sibling, 1),
        ])
        patched_main = incompressible_a + incompressible_b
        orig_local, orig_central, _, orig_size = renderer_patch.find_renderer(binary)
        comp = renderer_patch.compress_renderer(patched_main, orig_size)
        self.assertGreater(len(comp), orig_size)

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "language_server"
            target.write_bytes(binary)
            with mock.patch.object(renderer_patch, "patch_source", return_value=patched_main.decode("utf-8")):
                renderer_patch.patch_renderer(target)
            updated = target.read_bytes()
            self.assertEqual(len(updated), len(binary))
            self.assertEqual(updated[:offset], binary[:offset])
            self.assertEqual(updated[offset + archive_len:], binary[offset + archive_len:])
            # find_renderer must still locate main.js cleanly after repacking.
            renderer_patch.find_renderer(updated)
            with zipfile.ZipFile(io.BytesIO(updated[offset:offset + archive_len])) as zf:
                self.assertIsNone(zf.testzip())
                self.assertEqual(zf.read("main.js"), patched_main)
                self.assertEqual(zf.read("sibling.js"), sibling)

    def test_patch_renderer_raises_when_neither_slot_nor_repack_can_fit(self):
        rng = random.Random(99)
        original_main = bytes(rng.randrange(256) for _ in range(512)).hex().encode("ascii")
        huge_patched = bytes(rng.randrange(256) for _ in range(8192)).hex().encode("ascii")
        binary, _, _ = _build_embedded_zip_binary([
            ("main.js", original_main, 9),
            ("other.txt", b"small", 9),
        ])
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "language_server"
            target.write_bytes(binary)
            with mock.patch.object(renderer_patch, "patch_source", return_value=huge_patched.decode("utf-8")):
                with self.assertRaisesRegex(RuntimeError, "Patched renderer no longer fits in the language server"):
                    renderer_patch.patch_renderer(target)


if __name__ == "__main__":
    unittest.main()
