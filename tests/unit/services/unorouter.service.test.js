import { jest } from '@jest/globals';
import {
  UnoRouterService,
  isUnoRouterConfigured,
  buildUnoRouterMessages,
  parseUnoRouterSSE,
} from '../../../src/services/unorouter.service.js';
import { selectAiProvider } from '../../../src/controllers/ai.controller.js';
import { GeminiService } from '../../../src/services/gemini.service.js';

const analysis = { venue: 'Stadium', overall_risk: 'HIGH', bottlenecks: ['Gate A'], evacuation_route: 'Gate C' };
const mockRes = () => ({ setHeader: jest.fn(), write: jest.fn(), end: jest.fn() });
const streamOf = (...parts) =>
  (async function* () {
    const enc = new TextEncoder();
    for (const p of parts) yield enc.encode(p);
  })();

describe('UnoRouterService', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('detects configuration and selects provider', () => {
    delete process.env.UNOROUTER_API_KEY;
    expect(isUnoRouterConfigured()).toBe(false);
    expect(selectAiProvider()).toBe(GeminiService);
    process.env.UNOROUTER_API_KEY = 'sk-test';
    process.env.MOCK_MODE = 'false';
    expect(selectAiProvider()).toBe(UnoRouterService);
    process.env.MOCK_MODE = 'true';
    expect(selectAiProvider()).toBe(GeminiService);
  });

  it('streams tokens from UnoRouter as SSE', async () => {
    process.env.UNOROUTER_API_KEY = 'sk-test';
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: streamOf(
        'data: {"choices":[{"delta":{"content":"Open "}}]}\n\ndata: {"choices":[{"delta":',
        '{"content":"Gate C"}}]}\n\ndata: [DONE]\n\n',
      ),
    });
    const res = mockRes();
    await UnoRouterService.streamNarration({ message: 'status?', analysis, language: 'Hindi' }, res, fetchImpl);

    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.unorouter.com/v1/chat/completions');
    expect(opts.headers.Authorization).toBe('Bearer sk-test');
    const body = JSON.parse(opts.body);
    expect(body.stream).toBe(true);
    expect(body.messages[0].content).toMatch(/Hindi/);
    expect(res.write).toHaveBeenCalledWith(`data: ${JSON.stringify({ text: 'Open ' })}\n\n`);
    expect(res.write).toHaveBeenCalledWith(`data: ${JSON.stringify({ text: 'Gate C' })}\n\n`);
    expect(res.write).toHaveBeenLastCalledWith('data: [DONE]\n\n');
    expect(res.end).toHaveBeenCalled();
  });

  it('honours custom base URL and model', async () => {
    process.env.UNOROUTER_API_KEY = 'sk-test';
    process.env.UNOROUTER_BASE_URL = 'https://example.test/v1/';
    process.env.UNOROUTER_MODEL = 'openai/gpt-4o-mini';
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, status: 200, body: streamOf('data: [DONE]\n\n') });
    await UnoRouterService.streamNarration({ message: 'x', analysis }, mockRes(), fetchImpl);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://example.test/v1/chat/completions');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).model).toBe('openai/gpt-4o-mini');
  });

  it('throws AppError on upstream failure', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 401 });
    await expect(UnoRouterService.streamNarration({ message: 'x', analysis }, mockRes(), fetchImpl)).rejects.toMatchObject({
      statusCode: 502,
    });
  });

  it('reports interrupted streams gracefully', async () => {
    const body = (async function* () {
      throw new Error('socket closed');
    })();
    const res = mockRes();
    await UnoRouterService.streamNarration({ message: 'x', analysis }, res, jest.fn().mockResolvedValue({ ok: true, body }));
    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('stream interrupted'));
    expect(res.end).toHaveBeenCalled();
  });

  it('builds context-rich prompts and parses partial SSE', () => {
    const msgs = buildUnoRouterMessages({ message: 'q', analysis });
    expect(msgs[1].content).toMatch(/Gate A/);
    expect(buildUnoRouterMessages({ message: 'q' })[1].content).toMatch(/Active Stadium/);
    const [tokens, rest] = parseUnoRouterSSE('data: {"choices":[{"delta":{"content":"a"}}]}\ndata: bad\n: ping\ndata: {"x');
    expect(tokens).toEqual(['a']);
    expect(rest).toBe('data: {"x');
  });
});
