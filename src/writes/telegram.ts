import type { FetchLike } from '../poster/client.js';

export interface InlineButton { text: string; callback_data: string }

export interface TgUpdate {
  update_id: number;
  message?: { message_id: number; chat: { id: number }; from?: { id: number }; text?: string };
  callback_query?: {
    id: string; data?: string; from: { id: number; username?: string; first_name?: string };
    message?: { message_id: number; chat: { id: number } };
  };
}

export class TelegramError extends Error {
  constructor(public method: string, public code: number, message: string) {
    super(`Telegram ${method}: [${code}] ${message}`);
    this.name = 'TelegramError';
  }
}

/**
 * Minimal Bot API client. The bot token is part of the URL, so it is cut out of every error.
 * Only what the approval flow needs: send a card, edit it, answer a button press, read updates.
 */
export class TelegramBot {
  private fetchImpl: FetchLike;
  constructor(private token: string, opts: { fetch?: FetchLike; baseUrl?: string } = {}) {
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
    this.baseUrl = (opts.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  }
  private baseUrl: string;

  redact(text: string): string {
    return this.token ? text.split(this.token).join('***') : text;
  }

  async call<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new TelegramError(method, 0, this.redact((e as Error).message));
    }
    let json: any;
    try { json = await res.json(); } catch { throw new TelegramError(method, res.status, 'non-JSON response'); }
    if (!json?.ok) throw new TelegramError(method, Number(json?.error_code ?? res.status), this.redact(String(json?.description ?? 'error')));
    return json.result as T;
  }

  sendMessage(chatId: number, text: string, buttons?: InlineButton[][]): Promise<{ message_id: number }> {
    return this.call('sendMessage', {
      chat_id: chatId, text, disable_web_page_preview: true,
      ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
    });
  }

  /** Replaces the card text and drops its buttons (no reply_markup = no keyboard). */
  editMessageText(chatId: number, messageId: number, text: string): Promise<unknown> {
    return this.call('editMessageText', { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true });
  }

  answerCallbackQuery(id: string, text: string): Promise<unknown> {
    return this.call('answerCallbackQuery', { callback_query_id: id, text });
  }

  getUpdates(offset: number, timeoutSec: number): Promise<TgUpdate[]> {
    return this.call('getUpdates', { offset, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'] }, (timeoutSec + 10) * 1000);
  }
}
