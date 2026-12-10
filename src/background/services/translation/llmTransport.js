const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export function validateLLMInput(texts) {
  let count = 0;
  let size = 0;
  for (const text of texts) {
    if (text.length > 4096) throw new RangeError('A lyric unit exceeds 4096 characters.');
    count++;
    size += text.length;
    if (count > 4096 || size > 256 * 1024) throw new RangeError('Lyric input exceeds the request limits.');
  }
}

export function serializeLLMRequest(body) {
  const json = JSON.stringify(body);
  if (new TextEncoder().encode(json).length > MAX_REQUEST_BYTES) {
    throw new RangeError('LLM request exceeds 512 KiB.');
  }
  return json;
}

export function llmRequestSignal(signal) {
  const timeout = AbortSignal.timeout(300_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function fetchLLMJson(url, provider, { body, signal, ...options }) {
  signal = llmRequestSignal(signal);
  signal.throwIfAborted();
  const response = await fetch(url, { ...options, method: 'POST', body: serializeLLMRequest(body), signal });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`${provider} HTTP ${response.status}`);
  }
  if (!response.body) throw new Error(`${provider} returned an empty response.`);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new RangeError(`${provider} response exceeds 1 MiB.`);
      }
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(json + decoder.decode());
  } catch {
    throw new Error(`${provider} returned invalid JSON.`);
  }
}

export function cleanLLMJson(text) {
  const clean = text.replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, '').trim();
  if (!/^[\[{]/.test(clean)) {
    const fenced = clean.match(/\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}/i);
    if (fenced) return fenced[1];
  }
  const start = clean.search(/[\[{]/);
  if (start < 0) return clean;
  const end = clean.lastIndexOf(clean[start] === '[' ? ']' : '}');
  return end >= start ? clean.slice(start, end + 1) : clean;
}

export function chatMessages(model, systemPrompt, messages) {
  if (!isGemma(model)) return [{ role: 'system', content: systemPrompt }, ...messages];
  const [first, ...rest] = messages;
  return [{ ...first, content: `${systemPrompt}\n\n${first.content}` }, ...rest];
}

function isGemma(model) {
  return model?.toLowerCase().includes('gemma');
}

export async function fetchGeminiContent(apiKey, model, contents, { schema, systemPrompt, signal }) {
  const gemma = isGemma(model);
  if (gemma && systemPrompt) {
    const [first, ...rest] = contents;
    contents = [{ ...first, parts: [{ text: `${systemPrompt}\n\n${first.parts[0].text}` }] }, ...rest];
  }
  const data = await fetchLLMJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    'Gemini',
    {
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: {
        contents,
        ...(systemPrompt && !gemma ? { system_instruction: { parts: [{ text: systemPrompt }] } } : {}),
        generation_config: {
          temperature: 0,
          ...(!gemma ? { response_mime_type: 'application/json', responseSchema: schema } : {}),
        },
      },
    },
  );
  if (data?.promptFeedback?.blockReason) throw new Error('Gemini blocked the request.');
  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) && parts.filter(part => !part?.thought && typeof part?.text === 'string')
    .map(part => part.text).join('');
  if (!text) throw new Error('Gemini returned no message content.');
  return text;
}
