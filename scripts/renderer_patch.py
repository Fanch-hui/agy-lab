"""Patch the copied language server's bundled renderer at build time."""

import io
import mmap
import re
import shutil
import struct
import subprocess
import zipfile
import zlib
from pathlib import Path

from renderer_gemini import patch_gemini_models
from renderer_roles import patch_source as patch_orchestrator, replace_one


def inject_powertools_scope_bridge(source):
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required to build the Powertools renderer bridge")
    result = subprocess.run(
        [node, str(Path(__file__).with_name("powertools_scope_bridge.mjs"))],
        input=source.encode("utf-8"), capture_output=True,
    )
    if result.returncode:
        detail = result.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"Powertools renderer bridge failed: {detail or result.returncode}")
    return result.stdout.decode("utf-8")


def patch_source(source, *, powertools_scope_bridge=False, local_gemini=False):
    source = patch_orchestrator(source)
    if local_gemini:
        source = patch_gemini_models(source)
    # Keep the native account preference and local switch; only default an absent value to on.
    source = replace_one(
        source, r'(?<![\w$])([\w$]+\?\.get\("contextUsageIndicatorEnabled"\))==="true"',
        r'(\1??"true")==="true"', "context and quota indicator default",
    )
    if '"data-testid":"context-usage-indicator"' in source:
        source = replace_one(
            source,
            r'(\{asChild:!0\})(,[\w$]+\.createElement\([\w$]+,\{[^}]{0,160}'
            r'"data-testid":"context-usage-indicator")',
            r'{asChild:!0,openOnHover:!0,delay:250,closeDelay:150}\2',
            "context and quota indicator hover",
        )
    return inject_powertools_scope_bridge(source) if powertools_scope_bridge else source


def find_renderer(binary):
    local_matches = list(re.finditer(rb"PK\x03\x04.{26}main\.js", binary, re.S))
    if len(local_matches) != 1:
        raise RuntimeError("Embedded renderer local ZIP entry was not unique")
    local = local_matches[0].start()
    flags, method = struct.unpack_from("<HH", binary, local + 6)
    crc, size, raw_size = struct.unpack_from("<III", binary, local + 14)
    name_length, extra_length = struct.unpack_from("<HH", binary, local + 26)
    if flags != 0 or method != 8:
        raise RuntimeError("Embedded renderer ZIP layout is unsupported")

    data_start = local + 30 + name_length + extra_length
    entries = []
    position = data_start + size
    while True:
        position = binary.find(b"PK\x01\x02", position)
        if position < 0:
            break
        if binary[position + 46:position + 53] == b"main.js":
            if struct.unpack_from("<III", binary, position + 16) == (crc, size, raw_size):
                entries.append(position)
        position += 4
    if len(entries) != 1:
        raise RuntimeError("Embedded renderer central ZIP entry was not unique")
    central = entries[0]
    local_offset = struct.unpack_from("<I", binary, central + 42)[0]
    archive_start = local - local_offset
    end = binary.find(b"PK\x05\x06", central)
    if end < 0:
        raise RuntimeError("Embedded renderer ZIP directory is incomplete")
    central_size, central_offset = struct.unpack_from("<II", binary, end + 12)
    if end - central_size - central_offset != archive_start:
        raise RuntimeError("Embedded renderer ZIP offsets are inconsistent")
    return local, central, data_start, size


def patch_desktop_renderer(binary_path, platform, arch, version, *, powertools_scope_bridge=False):
    # The local Hub owns the key setting. SSH and WSL servers do not get a desktop REST client.
    local_gemini = version in ("2.38.0", "2.39.0", "2.40.0")
    if local_gemini:
        from bundle_gemini_env import patch_gemini_env
        from bundle_gemini_exec import patch_gemini_executor
        patch_gemini_env(binary_path, platform, arch, version)
        patch_gemini_executor(binary_path, platform, arch, version)
    return patch_renderer(binary_path, powertools_scope_bridge=powertools_scope_bridge, local_gemini=local_gemini)


def compress_renderer(data, limit, *, mem_levels=(7, 8, 6, 9, 5)):
    """Compress raw DEFLATE payload, trying memLevels that adapt better to large bundles."""
    best = None
    for mem_level in mem_levels:
        compressor = zlib.compressobj(level=9, wbits=-15, memLevel=mem_level)
        compressed = compressor.compress(data) + compressor.flush()
        if len(compressed) <= limit:
            return compressed
        if best is None or len(compressed) < len(best):
            best = compressed
    return best


def _repack_embedded_zip(binary, local, central, updated, compressed):
    """Repack the embedded renderer ZIP in place if main.js alone exceeds its original slot."""
    local_offset = struct.unpack_from("<I", binary, central + 42)[0]
    archive_start = local - local_offset
    end = binary.find(b"PK\x05\x06", central)
    if end < 0:
        raise RuntimeError("Embedded renderer ZIP directory is incomplete")
    central_size, central_offset, comment_len = struct.unpack_from("<IIH", binary, end + 12)
    if central_size == 0xFFFFFFFF or central_offset == 0xFFFFFFFF:
        return False
    archive_end = end + 22 + comment_len
    archive = bytes(binary[archive_start:archive_end])
    archive_len = len(archive)

    local_buf = bytearray()
    central_buf = bytearray()
    pos = central_offset
    cd_end = central_offset + central_size
    updated_crc = zlib.crc32(updated)
    updated_len = len(updated)

    while pos < cd_end:
        if archive[pos:pos + 4] != b"PK\x01\x02":
            raise RuntimeError("Embedded renderer central ZIP entry is malformed")
        flags, method = struct.unpack_from("<HH", archive, pos + 8)
        crc, comp_size, raw_size = struct.unpack_from("<III", archive, pos + 16)
        name_len, extra_len, cmt_len = struct.unpack_from("<HHH", archive, pos + 28)
        entry_local_offset = struct.unpack_from("<I", archive, pos + 42)[0]
        if flags & 0x08 or entry_local_offset == 0xFFFFFFFF:
            return False
        entry_cd_end = pos + 46 + name_len + extra_len + cmt_len
        name = archive[pos + 46:pos + 46 + name_len]

        if archive[entry_local_offset:entry_local_offset + 4] != b"PK\x03\x04":
            raise RuntimeError("Embedded renderer local ZIP entry is malformed")
        l_name_len, l_extra_len = struct.unpack_from("<HH", archive, entry_local_offset + 26)
        l_header_end = entry_local_offset + 30 + l_name_len + l_extra_len
        l_header = bytearray(archive[entry_local_offset:l_header_end])
        c_header = bytearray(archive[pos:entry_cd_end])
        payload = archive[l_header_end:l_header_end + comp_size]

        if name == b"main.js":
            payload = compressed
            meta = struct.pack("<III", updated_crc, len(payload), updated_len)
            l_header[14:26] = meta
            c_header[16:28] = meta
        elif method == 8 and flags == 0 and comp_size > 0:
            raw = zlib.decompress(payload, -15)
            candidate = compress_renderer(raw, comp_size - 1, mem_levels=(7, 8))
            if len(candidate) < len(payload):
                payload = candidate
                meta = struct.pack("<III", crc, len(payload), raw_size)
                l_header[14:26] = meta
                c_header[16:28] = meta

        struct.pack_into("<I", c_header, 42, len(local_buf))
        local_buf.extend(l_header)
        local_buf.extend(payload)
        central_buf.extend(c_header)
        pos = entry_cd_end

    eocd = bytearray(archive[end - archive_start:])
    needed = len(local_buf) + len(central_buf) + len(eocd)
    if needed > archive_len:
        return False
    slack = archive_len - needed
    new_central_offset = len(local_buf) + slack
    struct.pack_into("<II", eocd, 12, len(central_buf), new_central_offset)
    repacked = bytes(local_buf) + bytes(slack) + bytes(central_buf) + bytes(eocd)
    with zipfile.ZipFile(io.BytesIO(repacked)) as archive_check:
        if archive_check.testzip() is not None:
            raise RuntimeError("Repacked embedded renderer ZIP failed integrity verification")
    binary[archive_start:archive_end] = repacked
    return True


def patch_renderer(binary_path, *, powertools_scope_bridge=False, local_gemini=False):
    """Patch the embedded renderer in place and return the patched source."""
    with Path(binary_path).open("r+b") as stream:
        with mmap.mmap(stream.fileno(), 0) as binary:
            local, central, data_start, size = find_renderer(binary)
            source = zlib.decompress(binary[data_start:data_start + size], -15).decode("utf-8")
            patched = patch_source(source, powertools_scope_bridge=powertools_scope_bridge, local_gemini=local_gemini)
            updated = patched.encode("utf-8")
            compressed = compress_renderer(updated, size)
            if len(compressed) <= size:
                metadata = struct.pack("<III", zlib.crc32(updated), len(compressed), len(updated))
                binary[local + 14:local + 26] = metadata
                binary[central + 16:central + 28] = metadata
                binary[data_start:data_start + size] = compressed + bytes(size - len(compressed))
            elif not _repack_embedded_zip(binary, local, central, updated, compressed):
                raise RuntimeError(
                    f"Patched renderer no longer fits in the language server ({len(compressed)} > {size})"
                )
    return patched
