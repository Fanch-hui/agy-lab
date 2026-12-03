"""Patch the copied language server's bundled renderer at build time."""

import mmap
import re
import struct
import zlib
from pathlib import Path


# The host filters unavailable models and resolves each role's default separately.
# Keep its eligibility checks and offer their result to both role pickers.
ROLE_FILTER = re.compile(
    r'var d=new Set\(b==="orchestrator"\?c\.orchestrators:c\.executors\);'
    r'(return a\.filter\(f=>[^;{}]+?f\.modelId!==void 0)'
    r'&&d\.has\(f\.modelId\.replace\([A-Za-z_$][\w$]*,""\)\)'
)


# The host saves the last selected model here, but keeps each conversation's Orchestrator model
# only in page memory. A language server restart reloads every window on a new port, so the
# choice would silently return to the default. App storage survives both.
# The leading lookbehinds keep matching linear across the bundle's long encoded strings.
PERSISTENCE_START = re.compile(
    r'(?<![\w$])(?P<start>[\w$]+)=[\w$]+\("modelSelection/startPersistence"\);\s*'
    r'function [\w$]+\(\)\{var a=null,b=null,(?P<listener>[\w$]+)=[\w$]+\(\);'
)
PICK_ACTION = re.compile(r'(?<![\w$])(?P<pick>[\w$]+)=[\w$]+\.orchestratorModelPicked\b')
PICK_PERSISTENCE = """
(function(listener,start,pick){
const KEY="agy-lab.orchestratorPicks",LIMIT=500,storage=globalThis.window?.nativeStorage;
if(!storage)return;
const picksOf=state=>state?.modelSelection?.orchestratorByConversation??{};
const read=async()=>new Map(JSON.parse((await storage.getItems())?.[KEY]??"[]"));
const report=error=>console.error("[AGY Lab] Orchestrator model storage failed",error);
const known=new Map;
let writes=Promise.resolve();
listener.startListening({actionCreator:start,effect:async(_,{dispatch,getState})=>{
try{for(const [id,model] of await read()){
if(id in picksOf(getState()))continue;
known.set(id,model);
dispatch(pick({conversationId:id,model}));
}}catch(error){report(error)}
}});
listener.startListening({predicate:(_,now,before)=>picksOf(now)!==picksOf(before),effect:(_,{getState,getOriginalState})=>{
const now=picksOf(getState()),before=picksOf(getOriginalState());
const changed=Object.keys({...before,...now}).filter(id=>before[id]!==now[id]&&known.get(id)!==now[id]);
if(!changed.length)return;
for(const id of changed)now[id]===void 0?known.delete(id):known.set(id,now[id]);
writes=writes.then(async()=>{
const saved=await read();
for(const id of changed){saved.delete(id);if(now[id]!==void 0)saved.set(id,now[id]);}
await storage.updateItems({[KEY]:JSON.stringify([...saved].slice(-LIMIT))});
}).catch(report);
}});
})"""


def replace_one(pattern, replacement, source, description):
    patched, count = pattern.subn(replacement, source)
    if count != 1:
        raise RuntimeError(f"Unsupported runtime: expected one {description}, found {count}")
    return patched


def persist_orchestrator_picks(source):
    actions = PICK_ACTION.findall(source)
    if len(actions) != 1:
        raise RuntimeError(f"Unsupported runtime: expected one Orchestrator pick action, found {len(actions)}")

    def install(match):
        return f"{match[0]}{PICK_PERSISTENCE}({match['listener']},{match['start']},{actions[0]});"

    return replace_one(PERSISTENCE_START, install, source, "model selection persistence")


def patch_source(source):
    source = replace_one(ROLE_FILTER, r"\1", source, "Orchestrator role filter")
    return persist_orchestrator_picks(source)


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


def patch_renderer(binary_path):
    """Patch the embedded renderer in place and return the patched source."""
    with Path(binary_path).open("r+b") as stream:
        with mmap.mmap(stream.fileno(), 0) as binary:
            local, central, data_start, size = find_renderer(binary)
            source = zlib.decompress(binary[data_start:data_start + size], -15).decode("utf-8")
            patched = patch_source(source)
            updated = patched.encode("utf-8")
            compressor = zlib.compressobj(level=9, wbits=-15)
            compressed = compressor.compress(updated) + compressor.flush()
            if len(compressed) > size:
                raise RuntimeError("Patched renderer no longer fits in the language server")
            metadata = struct.pack("<III", zlib.crc32(updated), len(compressed), len(updated))
            binary[local + 14:local + 26] = metadata
            binary[central + 16:central + 28] = metadata
            binary[data_start:data_start + size] = compressed + bytes(size - len(compressed))
    return patched
