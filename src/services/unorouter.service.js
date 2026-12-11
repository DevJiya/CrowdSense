/**
 * @module UnoRouterService
 * @description Streams tactical AI narration through UnoRouter
 * (https://unorouter.com), an OpenAI-compatible multi-model LLM gateway.
 * Tokens are relayed to the client as Server-Sent Events using the same
 * wire format as GeminiService (`data: {"text": "..."}` ... `data: [DONE]`).
 */

import { AppError } from '../errors/AppError.js';
import { ErrorCodes } from '../errors/ErrorCodes.js';

const DEFAULT_BASE_URL = 'https://api.unorouter.com/v1';
const DEFAULT_MODEL = 'deepseek/deepseek-chat';

/** @returns {boolean} True when an UnoRouter key is configured. */
export const isUnoRouterConfigured = () => Boolean(process.env.UNOROUTER_API_KEY);

/**
 * Builds the chat messages sent to UnoRouter.
 * @param {Object} payload
 * @returns {Array<{role: string, content: string}>}
 */
export function buildUnoRouterMessages({ message, analysis = {}, language = 'English' }) {
  return [
    {
      role: 'system',
      content:
        'You are the CrowdSense AI Tactical Assistant for stadium crowd safety. ' +
        `Respond in ${language}. Give a concise, tactical assessment in a professional, ` +
        'security-oriented tone. Keep it under 100 words.',
    },
    {
      role: 'user',
      content:
        `CONTEXT:\n- Venue: ${analysis.venue || 'Active Stadium'}\n` +
        `- Risk Level: ${analysis.overall_risk}\n` +
        `- Bottlenecks: ${JSON.stringify(analysis.bottlenecks ?? [])}\n` +
        `- Evacuation Route: ${analysis.evacuation_route}\n\n` +
        `USER QUERY: "${message}"`,
    },
  ];
}

/**
 * Extracts content tokens from an OpenAI-style SSE buffer.
 * @param {string} buffer
 * @returns {[string[], string]} Tokens and the unprocessed remainder.
 */
export function parseUnoRouterSSE(buffer) {
  const tokens = [];
  const lines = buffer.split('\n');
  const remainder = lines.pop();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const delta = JSON.parse(data).choices?.[0]?.delta?.content;
      if (delta) tokens.push(delta);
    } catch {
      /* ignore keep-alive / partial frames */
    }
  }
  return [tokens, remainder];
}

export const UnoRouterService = {
  /**
   * Streams a tactical narration to the client via UnoRouter.
   * @param {Object} payload - { message, analysis, language }
   * @param {Object} httpResponse - Express response.
   * @param {Function} [fetchImpl] - Injectable fetch (for tests).
   */
  async streamNarration(payload, httpResponse, fetchImpl = globalThis.fetch) {
    const baseUrl = (process.env.UNOROUTER_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '');
    let upstream;
    try {
      upstream = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.UNOROUTER_API_KEY}`,
        },
        body: JSON.stringify({
          model: process.env.UNOROUTER_MODEL || DEFAULT_MODEL,
          messages: buildUnoRouterMessages(payload),
          stream: true,
          temperature: 0.4,
          max_tokens: 300,
        }),
      });
      if (!upstream.ok || !upstream.body) throw new Error(`UnoRouter responded ${upstream.status}`);
    } catch (error) {
      throw new AppError('UnoRouter AI narration failed', 502, ErrorCodes.EXTERNAL_SERVICE_FAILURE, true, {
        service: 'UnoRouter',
        originalError: error.message,
      });
    }

    httpResponse.setHeader('Content-Type', 'text/event-stream');
    httpResponse.setHeader('Cache-Control', 'no-cache');
    httpResponse.setHeader('Connection', 'keep-alive');

    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of upstream.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const [tokens, rest] = parseUnoRouterSSE(buffer);
        buffer = rest;
        for (const text of tokens) httpResponse.write(`data: ${JSON.stringify({ text })}\n\n`);
      }
    } catch (error) {
      httpResponse.write(`data: ${JSON.stringify({ text: ` [stream interrupted: ${error.message}]` })}\n\n`);
    }
    httpResponse.write('data: [DONE]\n\n');
    httpResponse.end();
  },
};
