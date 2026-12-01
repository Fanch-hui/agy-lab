"""Patch a copy of the official agy CLI for Google sign-in inside Lab.

The CLI embeds the same Go auth code as the desktop language server. Without these
patches its Google credentials share the original CLI's keychain entries and fallback
files. The launcher additionally sets AGY_CLI_FORCE_FILE_TOKEN_STORAGE so the main
token lives in the Lab profile. Only macOS arm64 1.5.16 has been located; other
targets build without Google sign-in.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_context import patch_macos_cap  # noqa: E402
from bundle_login import MacLayout, MacLoad, patch_macos_layout  # noqa: E402

# Same lengths as the desktop names; a separate account so the CLI never shares desktop Lab's login.
CLI_STORAGE_LITERALS = b"agy-lab-cli\0.agy-cli\0agy-lab-cli.plugins\0"

# Located by function name through the Go pclntab; the cave is the zero padding after
# __eh_frame at the end of __TEXT. Besides the desktop's eight sites the CLI loads the names in
# keychainAvailable, three pointer-receiver wrappers and its own two token stores.
# NewServerBackend and store.cliTokenStorage load the account name together with the product
# name and are left alone; AGY_CLI_FORCE_FILE_TOKEN_STORAGE keeps them off the keychain.
MACOS_CLI_1_5_16 = MacLayout(
    cave_offset=0x9639700,
    native_account_offset=0x3CE08E3,
    native_fallback_offset=0x3C7BD4F,
    native_plugin_offset=0x3D945F7,
    loads=(
        MacLoad(0xB557BC, "e29101f042dc1791630280d2", 2, "plugin"),    # authstore.pluginKeychain.Get
        MacLoad(0xB55810, "e49101f084dc1791650280d2", 4, "plugin"),    # authstore.pluginKeychain.Set
        MacLoad(0xB5586C, "e29101f042dc1791630280d2", 2, "plugin"),    # authstore.pluginKeychain.Delete
        MacLoad(0xB55EF4, "e19101f021dc1791620280d2", 1, "plugin"),    # authstore.keychainAvailable
        MacLoad(0xB58978, "e291019042dc1791630280d2", 2, "plugin"),    # (*pluginKeychain).Delete
        MacLoad(0xB589E8, "e291019042dc1791630280d2", 2, "plugin"),    # (*pluginKeychain).Get
        MacLoad(0xB58A64, "e491019084dc1791650280d2", 4, "plugin"),    # (*pluginKeychain).Set
        MacLoad(0xB562A4, "438c01d0638c2391640180d2", 3, "account"),   # authstore.pluginFallbackPath
        MacLoad(0xB57358, "438c01b0638c2391640180d2", 3, "account"),   # authstore.scopeFilePath
        MacLoad(0x1EE1C44, "e3ef00f0638c2391610180d2", 3, "account"),  # authclient.NewAuthClient
        MacLoad(0x1EF9724, "23ef00f0638c2391610180d2", 3, "account"),  # cli/backend/auth.defaultTokenStorage
        MacLoad(0x250BB74, "a4be00b0848c23916310849a", 4, "account"),  # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1E88A48, "83ef00f0633c3591e40b40b2", 3, "fallback", 4),  # codeassistclient.NewFileTokenStorage
        MacLoad(0x1E5CB60, "e5f000f0a53c3591e60b40b2", 5, "fallback", 6),  # codeassistclient.DefaultKeyringMarkerPath
    ),
)

# utils.GetCheckpointConfig, the same code as the desktop server (bundle_context.MACOS_CAP_CODE).
MACOS_CLI_CAP_OFFSETS = {"1.5.16": 0x13F9BE4}
MACOS_CLI_LAYOUTS = {"1.5.16": MACOS_CLI_1_5_16}


def google_login_supported(version, platform=sys.platform, binary=None):
    if platform != "darwin" or version not in MACOS_CLI_LAYOUTS:
        return False
    if binary is None:
        return True
    with Path(binary).open("rb") as stream:
        return stream.read(8) == bytes.fromhex("cffaedfe0c000001")


def patch_cli(binary, version):
    """Patch a copied macOS arm64 CLI in place and re-sign it ad hoc."""
    if version not in MACOS_CLI_LAYOUTS:
        raise ValueError(f"unsupported agy CLI version for Google sign-in: {version!r}")
    with Path(binary).open("r+b") as stream:
        patch_macos_layout(stream, MACOS_CLI_LAYOUTS[version], CLI_STORAGE_LITERALS)
        patch_macos_cap(stream, MACOS_CLI_CAP_OFFSETS[version])
    subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(binary)],
                   check=True, capture_output=True)
