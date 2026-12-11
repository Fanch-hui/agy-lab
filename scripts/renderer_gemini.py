"""Keep Lab selections available in the local desktop Gemini API key catalogue."""

import re
from pathlib import Path

from renderer_roles import IDENT, replace_one


def patch_gemini_models(source):
    # Hook the asynchronous user-status read before the native disposal/account check.
    binding = re.search(rf'if\(typeof a\.getUserStatus!=="function"\)[^;]{{1,100}}?\(({IDENT})\(({IDENT})\.UserStatusSchema', source)
    if not binding:
        raise RuntimeError("Unsupported runtime: missing Gemini user status binding")
    create, proto = binding.groups()
    hook = r'var \{userStatus:m\}=l\(await k\(a\.getUserStatus\(\)\)\);(?=if\(!f\(\)\))'
    source = replace_one(source, hook,
                         rf'\g<0>if(m?.isUsingLocalGeminiApiKey)m=await agyLabGeminiStatus(m,{create},{proto});',
                         "Gemini local catalogue")
    source = replace_one(source, r'modelUrl:a\.modelUrl,modelId:a\.modelId\|\|void 0',
                         r'\g<0>,agyLabByok:a.agyLabByok', "Gemini local model option")
    # An execution role is a bare enum and cannot carry a per-request override.
    source = replace_one(source, r'!agyLabIsExecutorCompanion\(f\)(?=\)\})',
                         r'\g<0>&&!f.agyLabByok', "Gemini local role exclusion")
    source = replace_one(source, r'm=g\?\.modelAlias,n=g\?\.value,p=g\?\.label,q=g\?\.isCustom',
                         r'm=g?.modelAlias,n=g?.agyLabByok?.modelId??g?.value,p=g?.label,q=g?.isCustom',
                         "Gemini request model")
    source = replace_one(
        source,
        rf'(v=\(0,{IDENT}\.useMemo\)\(\(\)=>\{{)(if\(q&&p\)\{{var {IDENT}=k\?\.customModels\?k\.customModels\[p\]:void 0;'
        rf'return {IDENT}\}}\}},\s*)\[q,p,k\]',
        r'\1if(g?.agyLabByok)return g.agyLabByok;\2[g,q,p,k]', "Gemini request settings",
    )
    source = replace_one(
        source, r'a=c\.isCustom&&c\.label&&a\?a\(c\.label\):void 0;if\(c=c\.value\)',
        r'a=c.agyLabByok??(c.isCustom&&c.label&&a?a(c.label):void 0);if(c=c.agyLabByok?.modelId??c.value)',
        "Gemini model override",
    )
    source = replace_one(
        source,
        r'l\.value&&\(b\.plannerConfig\.planModel=l\.value,l\.value!==',
        r'l.value&&(b.plannerConfig.planModel=l.agyLabByok?.modelId??l.value,b.plannerConfig.planModel!==',
        "Gemini help model override",
    )
    source = replace_one(source, r'"Using your Gemini API key"',
                         r'(Q?.agyLabByok?"Using your Lab connection":\g<0>)', "Gemini billing note")
    helpers = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")
    return replace_one(source, r'function agyLabParsePick\(value\)', lambda m: helpers + "\n" + m[0],
                       "Gemini catalogue helpers")
