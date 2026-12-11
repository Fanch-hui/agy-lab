import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from renderer_gemini import patch_gemini_models


# The isolated hooks run without a browser, native credentials or UI interaction.
SOURCE = """
function agyLabParsePick(value){}
async function status(a){
  const k=x=>x,l=k,f=()=>false;
  if(typeof a.getUserStatus!=="function")h==="clearStatus"&&p(MB(Dc(I.UserStatusSchema)));else{var {userStatus:m}=l(await k(a.getUserStatus()));if(!f()){return m}}
}
function option(a){return {label:a.label,value:a.modelOrAlias.choice.value,modelUrl:a.modelUrl,modelId:a.modelId||void 0}}
function roles(a){return a.filter(f=>!agyLabIsExecutorCompanion(f))}
function send(g,k){const m=g?.modelAlias,n=g?.value,p=g?.label,q=g?.isCustom,
  v=(0,F.useMemo)(()=>{if(q&&p){var D=k?.customModels?k.customModels[p]:void 0;return D}},[q,p,k]);
  return {planModel:n,customModelInfoOverride:v};
}
function override(c){var a,b={};a=c.isCustom&&c.label&&a?a(c.label):void 0;if(c=c.value)b={planModel:c,customModelInfoOverride:a};return b}
function help(l,b){l.value&&(b.plannerConfig.planModel=l.value,l.value!==I.Model.GOOGLE_GEMINI_INTERNAL_BYOM&&(b.plannerConfig.customModelInfoOverride=void 0));return b.plannerConfig}
function note(Q){return "Using your Gemini API key"}
"""

CHECK = """
const assert=require('node:assert/strict');
const Dc=(_,value)=>value;
const I={Model:{GOOGLE_GEMINI_INTERNAL_BYOM:326,PLACEHOLDER_M1200:2200}};
const F={useMemo:f=>f()},agyLabIsExecutorCompanion=()=>false;
const window={__agyLabBridge:{invoke:async()=>({models:[{id:'agy-ext-x',displayName:'GPT',model:'MODEL_PLACEHOLDER_M1200'}]})}};
const userStatus={isUsingLocalGeminiApiKey:true,cascadeModelConfigData:{
  clientModelConfigs:[{modelOrAlias:{choice:{value:42}},label:'Gemini',modelId:'gemini'}],
  clientModelSorts:[{name:'Recommended',groups:[{modelLabels:['Gemini']}]}]}};
(async()=>{
 const result=await status({getUserStatus:async()=>({userStatus})});
 const choices=result.cascadeModelConfigData.clientModelConfigs.map(option);
 const [native,external]=choices;
 assert.equal(external.value,2200);
 assert.deepEqual(roles(choices),[native]);
 assert.equal(send(native).planModel,42);
 assert.equal(send(native).customModelInfoOverride,undefined);
 const planned=send(external);
 assert.equal(planned.planModel,326);
 assert.equal(planned.customModelInfoOverride.modelName,'gemini-api://127.0.0.1/models/agy-ext-x');
 assert.deepEqual(override(external),planned);
 assert.deepEqual(help(external,{plannerConfig:override(external)}),planned);
 assert.equal(note(external),'Using your Lab connection');
 assert.equal(note(native),'Using your Gemini API key');
})().catch(e=>{console.error(e);process.exitCode=1});
"""


class GeminiRendererTest(unittest.TestCase):
    def test_lab_slots_map_to_native_custom_requests_only_when_sending(self):
        result = subprocess.run(["node", "-"], input=patch_gemini_models(SOURCE) + CHECK,
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_refuses_partial_integration_after_a_host_change(self):
        with self.assertRaisesRegex(RuntimeError, "Gemini request settings"):
            patch_gemini_models(SOURCE.replace("q&&p", "p&&q"))
