import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OpenAICompatibleLLMProvider } from './llm-provider.js';
import { InMemoryDecisionRepository } from './repository.js';
import { createDecisionEngineServer } from './server.js';
import { SupabaseDecisionRepository } from './supabase-repository.js';
function loadDotEnv() {
    const envPath = resolve(process.cwd(), '.env');
    if (!existsSync(envPath))
        return;
    const content = readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#'))
            continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx <= 0)
            continue;
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();
        if (process.env[key] === undefined || process.env[key] === '') {
            process.env[key] = val;
        }
    }
}
loadDotEnv();
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const apiKey = process.env.ENGINE_API_KEY?.trim() || undefined;
const supabaseUrl = process.env.SUPABASE_URL?.trim();
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const storageMode = supabaseUrl && supabaseServiceRoleKey ? 'supabase' : 'in-memory';
const repo = storageMode === 'supabase' && supabaseUrl && supabaseServiceRoleKey
    ? new SupabaseDecisionRepository({
        url: supabaseUrl,
        serviceRoleKey: supabaseServiceRoleKey,
    })
    : new InMemoryDecisionRepository();
const llmApiKey = process.env.LLM_API_KEY?.trim();
const llmBaseUrl = process.env.LLM_BASE_URL?.trim() ||
    'https://generativelanguage.googleapis.com/v1beta/openai';
const llmModel = process.env.LLM_MODEL?.trim() || 'gemini-3.5-flash-lite';
const llm = llmApiKey
    ? new OpenAICompatibleLLMProvider({
        baseUrl: llmBaseUrl,
        apiKey: llmApiKey,
        model: llmModel,
    })
    : undefined;
const server = createDecisionEngineServer(repo, llm, {
    apiKey,
    storageMode,
    llmModel,
});
server.listen(port, host, () => {
    const llmMode = llm ? `enabled (${llmModel})` : 'disabled (deterministic fallback)';
    const authMode = apiKey ? 'enabled' : 'disabled';
    console.log(`[decision-engine] listening on http://${host}:${port} | storage=${storageMode} | llm=${llmMode} | auth=${authMode}`);
    console.log(`[decision-engine] live Arabic demo UI: http://localhost:${port}/demo`);
});
function shutdown(signal) {
    console.log(`[decision-engine] received ${signal}, shutting down gracefully...`);
    server.close((err) => {
        if (err) {
            console.error('[decision-engine] error during shutdown:', err);
            process.exit(1);
        }
        process.exit(0);
    });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
