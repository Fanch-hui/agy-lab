"""Package the standalone installer from committed project files."""

import argparse
import subprocess
import tempfile
from pathlib import Path

from bundle_base import PROJECT_ROOT


def package_installer(output):
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    prefix = "Antigravity-Lab-Installer/"
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        staged = Path(temporary) / "installer.zip"
        subprocess.run([
            "git", "archive", "--format=zip", f"--prefix={prefix}", "-o", str(staged), "HEAD", "--",
            "Install.cmd", "Install.command", "LICENSE", "README.md", "README.en.md", "package.json",
            "lab", "plugins", "scripts",
        ], cwd=PROJECT_ROOT, check=True)
        staged.replace(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=PROJECT_ROOT / "dist/Antigravity-Lab-Installer.zip")
    args = parser.parse_args()
    try:
        package_installer(args.output)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
    print(f"已生成安装包：{args.output}")
