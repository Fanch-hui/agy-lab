import json
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from renderer_patch import patch_source


NATIVE_PICKER = (
    'const E$=/-(low|medium|high|xhigh|max)$/;'
    'function choices(a,b,c){var d=new Set(b==="orchestrator"?c.orchestrators:c.executors);'
    'return a.filter(f=>!f.disabled&&!f.isCustom&&f.value!==0&&!f.coordinator&&'
    'f.modelId!==void 0&&d.has(f.modelId.replace(E$,"")))}'
)

# The host's model selection persistence, reduced to the parts the patch connects to.
NATIVE_SELECTION = """
const bl=type=>Object.assign(payload=>({type,payload}),{type});
const actions={orchestratorModelPicked:bl("modelSelection/orchestratorModelPicked")};
var GD=actions.orchestratorModelPicked;
let listeners;const Bl=()=>({startListening:entry=>listeners.push(entry),middleware:0});
var A3a=bl("modelSelection/startPersistence");
function B3a(){var a=null,b=null,c=Bl();return c.middleware}
"""

RELOAD_HARNESS = """
const disk = {};
globalThis.window = {nativeStorage: {
    async getItems() { return {...disk}; },
    async updateItems(changes) {
        for (const [key, value] of Object.entries(changes)) value === null ? delete disk[key] : disk[key] = value;
    },
}};
const settled = () => new Promise(resolve => setTimeout(resolve, 5));
// Each call is one page load: new memory, same app storage.
async function openPage(initial = {}) {
    listeners = [];
    B3a();
    const page = listeners;
    let state = {modelSelection: {orchestratorByConversation: initial}};
    function dispatch(action) {
        const before = state;
        if (action.type === GD.type) {
            const {conversationId, model} = action.payload;
            const picks = {...before.modelSelection.orchestratorByConversation};
            if (model === 0) delete picks[conversationId];
            else picks[conversationId] = model;
            state = {modelSelection: {orchestratorByConversation: picks}};
        }
        for (const {actionCreator, predicate, effect} of page) {
            if (actionCreator ? actionCreator.type === action.type : predicate(action, state, before)) {
                effect(action, {dispatch, getState: () => state, getOriginalState: () => before});
            }
        }
    }
    dispatch(A3a());
    await settled();
    return {
        picks: () => state.modelSelection.orchestratorByConversation,
        async pick(conversationId, model) { dispatch(GD({conversationId, model})); await settled(); },
    };
}
"""


def run_renderer(script):
    source = patch_source(NATIVE_PICKER + NATIVE_SELECTION) + script
    return json.loads(subprocess.check_output(["node"], input=source, text=True))


class RendererRolesTest(unittest.TestCase):
    def test_both_roles_offer_the_same_eligible_models(self):
        result = run_renderer("""
            const roles = {orchestrators: ['planner'], executors: ['executor']};
            const options = [
                {modelId: 'planner-high'}, {modelId: 'executor'}, {modelId: 'chat-only'},
                {modelId: 'agy-ext-local'}, {modelId: 'disabled', disabled: true},
                {modelId: 'custom', isCustom: true}, {modelId: 'coordinator', coordinator: true},
                {modelId: 'alias', value: 0}, {},
            ];
            const result = ['orchestrator', 'executor'].map(role =>
                choices(options, role, roles).map(option => option.modelId));
            console.log(JSON.stringify(result));
        """)
        expected = ["planner-high", "executor", "chat-only", "agy-ext-local"]
        self.assertEqual(result, [expected, expected])

    def test_orchestrator_picks_survive_page_reloads(self):
        result = run_renderer(RELOAD_HARNESS + """
            (async () => {
                const first = await openPage();
                await first.pick('a', 525);
                await first.pick('b', 1251);
                const reloaded = await openPage();
                const restored = reloaded.picks();
                await reloaded.pick('a', 532);
                await reloaded.pick('b', 0);
                await reloaded.pick('a', 525);
                console.log(JSON.stringify([restored, (await openPage()).picks()]));
            })();
        """)
        self.assertEqual(result, [{"a": 525, "b": 1251}, {"a": 525}])

    def test_windows_keep_each_others_picks_and_newer_choices_win(self):
        result = run_renderer(RELOAD_HARNESS + """
            (async () => {
                const one = await openPage();
                const two = await openPage();
                await one.pick('a', 525);
                await two.pick('b', 532);
                console.log(JSON.stringify((await openPage({a: 1200})).picks()));
            })();
        """)
        self.assertEqual(result, {"a": 1200, "b": 532})

    def test_unknown_selection_persistence_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "Unsupported runtime"):
            patch_source(NATIVE_PICKER)
