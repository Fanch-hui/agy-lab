import hashlib
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from bundle_gemini_env import ENV_LOADS
from bundle_gemini_exec import _arm_branch, _arm_edits, _x64_edits, patch_gemini_executor
from bundle_gemini_layouts import ARM64, LAYOUTS, X64
from test_bundle_wsl import make_elf


def branch_target(pc, code, arch):
    if arch == "x64":
        assert code[0] == 0xE9
        return pc + 5 + struct.unpack_from("<i", code, 1)[0]
    word, = struct.unpack_from("<I", code)
    assert word >> 26 == 5
    return pc + 4 * ((word & 0x1FFFFFF) - (word & 0x2000000))


class GeminiExecutorTest(unittest.TestCase):
    def test_every_supported_server_returns_to_both_native_functions(self):
        self.assertEqual(set(LAYOUTS), set(ENV_LOADS))
        for key, (pad, (lookup, _, _), (execution, size, _)) in LAYOUTS.items():
            with self.subTest(key=key):
                arch = key[1]
                if arch == "arm64":
                    edits = _arm_edits(pad, lookup, execution, bytes(size))
                    load, resume, barrier, switch, cleanup = 0x2c, 0x18, 0x1c, 0x38, 0x50
                    self.assertEqual(edits[2][1], struct.pack("<I", 8))
                else:
                    edits = _x64_edits(pad, lookup, execution, bytes(size))
                    load, resume, barrier, switch, cleanup = 0x36, 0x12, 0x17, 0x36, 0x44
                    self.assertEqual(edits[3][1], struct.pack("<i", 0x40))
                code = edits[0][1]
                self.assertEqual(edits[1][0], lookup + load)
                self.assertEqual(branch_target(*edits[1], arch), pad)
                self.assertEqual(branch_target(pad + resume, code[resume:], arch),
                                 lookup + load + len(edits[1][1]))
                self.assertEqual(branch_target(*edits[-2], arch), pad + barrier)
                self.assertEqual(branch_target(*edits[-1], arch), pad + switch)
                self.assertEqual(branch_target(pad + 0x114, code[0x114:], arch), execution + cleanup)
                self.assertEqual(edits[-1][0] + len(edits[-1][1]), execution + cleanup)

    def test_rejects_mismatch_or_occupied_padding_before_writing(self):
        for arch, adapter in [('arm64', ARM64), ('x64', X64)]:
            with tempfile.TemporaryDirectory() as tmp:
                binary = Path(tmp) / 'server'
                key = ('linux', arch, '2.39.0')
                data = make_elf(filesz=0x600)
                data.extend(bytes(0x600 - len(data)))
                if arch == 'arm64':
                    struct.pack_into('<H', data, 18, 183)
                function = (0x100, hashlib.sha256(bytes(0x100)).hexdigest())
                layout = (0x300, (0x100, *function), (0x200, *function))
                with patch.dict(LAYOUTS, {key: layout}):
                    for offset in [0x110, 0x240, 0x300 + len(adapter) - 1]:
                        modified = bytearray(data)
                        modified[offset] = 1
                        binary.write_bytes(modified)
                        with self.assertRaises(ValueError):
                            patch_gemini_executor(binary, *key)
                        self.assertEqual(binary.read_bytes(), modified)
                    binary.write_bytes(data)
                    patch_gemini_executor(binary, *key)
                    self.assertNotEqual(binary.read_bytes(), data)
                    with self.assertRaises(ValueError):
                        patch_gemini_executor(binary, *key)

    def test_unsupported_inputs(self):
        with self.assertRaises(ValueError):
            patch_gemini_executor("unopened-file", "win32", "arm64", "2.38.0")
        for target in (1, 1 << 27, -(1 << 27) - 4):
            with self.assertRaises(ValueError):
                _arm_branch(0, target)
