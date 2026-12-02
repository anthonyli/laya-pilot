import path from 'node:path';
import { codeRoot, dataRoot, venvPython } from './entry.mjs';
import { Laya } from './model.mjs';

// Capture builds the request from value-free field semantics. Parse provider options and
// start inference only after the recorder encounters an ambiguous field.
export function createRecordingModel(options = {}) {
    let model;
    async function decideRecordingField(state, criteria) {
        model ??= new Laya(
            options.python || process.env.LAYA_PYTHON || venvPython,
            path.join(codeRoot, 'scripts', 'worker.py'),
            options.model ||
                process.env.LAYA_MODEL ||
                path.join(dataRoot, 'models', 'laya-multilingual'),
            undefined,
            {
                decisionStrategy: 'fallback',
                provider: options.provider || process.env.LAYA_PROVIDER || 'api',
                base: options['api-base'] || process.env.LAYA_API_BASE,
                model: options['api-model'] || process.env.LAYA_API_MODEL || 'laya-decision',
                getKey: () => process.env.LAYA_API_KEY,
                timeout: Number(options['api-timeout'] || process.env.LAYA_API_TIMEOUT || 30000),
            },
        );
        return model.request({ action: 'decide', state, criteria });
    }
    return {
        decideRecordingField: options['record-model'] === false ? undefined : decideRecordingField,
        close: () => model?.close(),
    };
}
