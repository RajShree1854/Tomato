export interface ReadOnlyTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface LlmClient {
  answer(question: string, systemPrompt: string, tools: readonly ReadOnlyTool[]): Promise<string>;
}

interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
  extra_content?: Record<string, unknown>;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  extra_content?: Record<string, unknown>;
}

interface OpenAiResponse {
  choices?: Array<{
    message?: ChatMessage;
  }>;
}

const MAX_TOOL_ROUNDS = 3;

export class OpenAiLlmClient implements LlmClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly timeoutMs: number,
  ) {}

  async answer(
    question: string,
    systemPrompt: string,
    tools: readonly ReadOnlyTool[],
  ): Promise<string> {
    const endpoint = `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
    const toolDefs = tools.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: question },
    ];

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages,
          tools: toolDefs,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new Error(`LLM request failed with status ${response.status}: ${bodyText.slice(0, 300)}`);
      }

      const data = (await response.json()) as OpenAiResponse;
      const message = data.choices?.[0]?.message;
      if (!message) {
        throw new Error('LLM returned an empty response');
      }

      const toolCalls = message.tool_calls;
      if (!toolCalls || toolCalls.length === 0) {
        const text = message.content?.trim();
        if (!text) {
          throw new Error('LLM returned empty content');
        }
        return text;
      }

      const assistantMessage: ChatMessage = {
        role: 'assistant',
        content: message.content ?? null,
        tool_calls: toolCalls,
      };
      if (message.extra_content !== undefined) {
        assistantMessage.extra_content = message.extra_content;
      }
      messages.push(assistantMessage);

      for (const call of toolCalls) {
        const tool = toolMap.get(call.function.name);
        if (!tool) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify({ error: 'Unknown tool' }),
          });
          continue;
        }
        let parsedArgs: Record<string, unknown> = {};
        try {
          const decoded = JSON.parse(call.function.arguments || '{}') as unknown;
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            parsedArgs = decoded as Record<string, unknown>;
          }
        } catch {
          parsedArgs = {};
        }
        const toolOutput = await tool.execute(parsedArgs);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(toolOutput),
        });
      }
    }

    throw new Error('LLM exceeded maximum tool calling rounds');
  }
}
