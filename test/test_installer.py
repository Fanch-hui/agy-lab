import errno
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import install


class StandaloneInstallTest(unittest.TestCase):
    def test_existing_destination_and_original_directory_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "official"
            archive = source / install.application_file()
            archive.parent.mkdir(parents=True)
            archive.write_bytes(b"official")
            existing = root / "installed" / ("Antigravity Lab.app" if sys.platform == "darwin" else "Antigravity Lab")
            existing.mkdir(parents=True)
            (existing / "previous").write_text("keep")
            for parent in [existing.parent, source]:
                with self.subTest(parent=parent):
                    result = subprocess.run([sys.executable, install.__file__, "--source", source,
                                             "--install-dir", parent], capture_output=True, stdin=subprocess.DEVNULL)
                    self.assertNotEqual(result.returncode, 0)
            self.assertEqual((existing / "previous").read_text(), "keep")
            self.assertEqual(archive.read_bytes(), b"official")

    def test_failed_cross_volume_install_does_not_publish_partial_application(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            built, target = root / "built", root / "applications" / "Lab"
            built.mkdir()
            with patch.object(Path, "rename", side_effect=OSError(errno.EXDEV, os.strerror(errno.EXDEV))), \
                 patch.object(sys, "platform", "linux"), \
                 patch.object(install.shutil, "copytree", side_effect=OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))):
                with self.assertRaises(OSError):
                    install.publish(built, target)
            self.assertTrue(built.exists())
            self.assertEqual(list(target.parent.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
