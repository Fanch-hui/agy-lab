// The signed-in local key provider replaces the entire chat catalogue. Keep its
// native entries and append just the locally configured, ordinary Lab choices.
async function agyLabGeminiStatus(status, create, proto) {
    const config = status?.cascadeModelConfigData;
    if (!status?.isUsingLocalGeminiApiKey || !config?.clientModelConfigs?.length ||
        !window.__agyLabBridge?.invoke) return status;
    try {
        const lab = await window.__agyLabBridge.invoke('gemini-external-models');
        return agyLabAppendGeminiModels(status, lab, create, proto);
    } catch (error) {
        console.error('[AGY Lab] Could not load local models for Gemini API key mode', error);
        return status;
    }
}

function agyLabAppendGeminiModels(status, lab, create, proto) {
    const config = status.cascadeModelConfigData;
    const slots = new Set(config.clientModelConfigs.map(model => model.modelOrAlias?.choice?.value));
    const ids = new Set(config.clientModelConfigs.map(model => model.modelId));
    const labels = new Set(config.clientModelConfigs.map(model => model.label));
    const extra = [];
    for (const model of lab.models) {
        const {id, displayName: label, supportedMimeTypes, iconDetails, maxTokens, maxOutputTokens} = model;
        const value = proto.Model[model.model.replace(/^MODEL_/, '')];
        if (!value || slots.has(value) || ids.has(id) || labels.has(label)) continue;
        const modelOrAlias = create(proto.ModelOrAliasSchema, {choice: {case: 'model', value}});
        const option = create(proto.ClientModelConfigSchema, {
            modelId: id, modelOrAlias, label, supportedMimeTypes, iconDetails, supportsImages: model.supportsImages,
        });
        // Keep the stable slot for picks. At send time the native Gemini catalogue
        // accepts only its custom-model enum plus a per-request ModelInfo override.
        option.agyLabByok = create(proto.ModelInfoSchema, {
            modelId: proto.Model.GOOGLE_GEMINI_INTERNAL_BYOM,
            modelName: 'gemini-api://127.0.0.1/models/' + id,
            displayName: label, maxTokens, maxOutputTokens,
        });
        extra.push(option);
        slots.add(value);
        labels.add(label);
        ids.add(id);
    }
    if (!extra.length) return status;
    const clientModelSorts = config.clientModelSorts.map(sort => {
        const [first, ...rest] = sort.groups;
        if (!first || sort.name.toLowerCase() !== 'recommended') return sort;
        const modelLabels = [...first.modelLabels, ...extra.map(model => model.label)];
        return {...sort, groups: [{...first, modelLabels}, ...rest]};
    });
    return {...status, cascadeModelConfigData: {
        ...config, clientModelConfigs: [...config.clientModelConfigs, ...extra], clientModelSorts,
        groupedModels: {...lab.groupedModels, ...config.groupedModels},
    }};
}
