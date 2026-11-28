import type { LLMProvider } from './ai-bridge.js';

export interface OpenAICompatibleLLMConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  return match ? match[1].trim() : trimmed;
}

/**
 * OpenAI-compatible Chat Completions LLMProvider using Node's built-in fetch
 * with AbortController timeout enforcement.
 */
export class OpenAICompatibleLLMProvider implements LLMProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OpenAICompatibleLLMConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.fetchImpl = config.fetchFn ?? fetch;
  }

  private async callChatCompletions(
    systemPrompt: string,
    userPrompt: string,
    jsonMode: boolean,
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(
          `LLM API error (${res.status} ${res.statusText}): ${errText}`,
        );
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const content = data.choices?.[0]?.message?.content;
      if (!content || content.trim().length === 0) {
        throw new Error('LLM API returned an empty completion');
      }
      return content;
    } finally {
      clearTimeout(timer);
    }
  }

  async completeJson(systemPrompt: string, userPrompt: string): Promise<unknown> {
    const content = await this.callChatCompletions(systemPrompt, userPrompt, true);
    const cleaned = stripMarkdownFences(content);
    try {
      return JSON.parse(cleaned) as unknown;
    } catch (err) {
      throw new Error(
        `LLM returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async completeText(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.callChatCompletions(systemPrompt, userPrompt, false);
  }
}
