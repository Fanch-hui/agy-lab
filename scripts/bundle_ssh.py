"""Point the original app's SSH remote at Lab's own server and directories.

The host runs Lab's patched Linux server, always uploaded from this computer
(never the original release from the public bucket), installed under its own
root with its data in ~/.agy-lab/gemini. The original app's SSH install and
~/.gemini (and the account signed in there) on the same host stay untouched.
"""

from bundle_base import replace_once, update_file

SSH = "require('../lab/ssh.cjs')"


def patch_remote_types(remote):
    def transform(source):
        return replace_once(
            source,
            "exports.REMOTE_INSTALL_ROOT = '.antigravity-hub-server';",
            f"exports.REMOTE_INSTALL_ROOT = {SSH}.INSTALL_ROOT;",
            "SSH install root",
        )

    update_file(remote / "types.js", transform)


def patch_server_artifacts(remote):
    def transform(source):
        # The version and remote-path overrides would run another server.
        source = replace_once(
            source,
            "    const env = opts.env ?? process.env;",
            "    const env = {};",
            "SSH server overrides",
        )
        return replace_once(
            source,
            "    const artifacts = serverArtifactsWithoutLookup(opts);\n    if (artifacts.remotePath) {",
            "    const artifacts = serverArtifactsWithoutLookup(opts);\n"
            f"    return {{ artifacts: {SSH}.artifacts(artifacts.version) }};\n"
            "    if (artifacts.remotePath) {",
            "SSH server artifact lookup",
        )

    update_file(remote / "serverArtifacts.js", transform)


def patch_upload(remote):
    def transform(source):
        return replace_once(
            source,
            """        try {
            if (!url) {
                throw new Error('no download URL');
            }
            // No redirects: the host's own download allows none off https.
            const res = await this.opts.fetch(url, { signal, redirect: 'error' });
            if (!res.ok || !res.body) {
                await res.body?.cancel().catch(() => { });
                throw new Error(`HTTP ${res.status}`);
            }
            const body = stream_1.Readable.fromWeb(res.body);""",
            f"""        const labSource = {SSH}.uploadSource(url);
        if (labSource.error) {{
            throw new types_1.RemoteError('INSTALL_FAILED', labSource.error, {{ explainsItself: true }});
        }}
        try {{
            const body = labSource.stream();""",
            "SSH server upload",
        )

    update_file(remote / "sshConnection.js", transform)


BOOTSTRAP_EDITS = (
    (
        "  agy_bindir=$agy_root/bin/$agy_version-$agy_arch",
        f"  agy_iver=$agy_version-${{{SSH}.serverTag()}}\n"
        "  agy_bindir=$agy_root/bin/$agy_iver-$agy_arch",
        "SSH install directory",
    ),
    (
        "  agy_log=$agy_datadir/ls-$agy_version.log",
        "  agy_log=$agy_datadir/ls-$agy_iver.log",
        "SSH server log",
    ),
    (
        "  agy_daemon=$HOME/.gemini/$agy_appdir/daemon",
        f"  agy_daemon=$HOME/${{{SSH}.GEMINI_DIR}}/$agy_appdir/daemon",
        "SSH discovery directory",
    ),
    (
        '  for agy_f in "$HOME"/.gemini/*/daemon/ls_*.json; do',
        f'  for agy_f in "$HOME"/${{{SSH}.GEMINI_DIR}}/*/daemon/ls_*.json; do',
        "SSH prune discovery scan",
    ),
    (
        '    case $agy_n in "$agy_version-$agy_arch"|"$agy_k1"|"$agy_k2") continue ;; esac',
        '    case $agy_n in "$agy_iver-$agy_arch"|"$agy_k1"|"$agy_k2") continue ;; esac',
        "SSH prune kept install",
    ),
    (
        "  agy_download || agy_upload",
        "  agy_why='AGY Lab uploads its own server'\n  agy_upload",
        "SSH server download",
    ),
    (
        "  set --${lsArgs}",
        f'  set --${{lsArgs}} --gemini_dir "$HOME/${{{SSH}.GEMINI_DIR}}" --config_dir config',
        "SSH server arguments",
    ),
    (
        '    mkdir -p "$agy_root/bin" "$agy_datadir" 2>/dev/null ||',
        f"${{{SSH}.SHARE_SCRIPT}}\n"
        '    mkdir -p "$agy_root/bin" "$agy_datadir" 2>/dev/null ||',
        "SSH server start",
    ),
)


def patch_bootstrap(remote):
    def transform(source):
        for expected, replacement, description in BOOTSTRAP_EDITS:
            source = replace_once(source, expected, replacement, description)
        return source

    update_file(remote / "bootstrapScript.js", transform)


def patch_ssh(app_root):
    remote = app_root / "dist" / "remote"
    patch_remote_types(remote)
    patch_server_artifacts(remote)
    patch_upload(remote)
    patch_bootstrap(remote)
