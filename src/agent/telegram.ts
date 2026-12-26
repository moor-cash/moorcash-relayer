/**
 * The owner's chat with the agent, over Telegram's bot API. The agent asks Telegram for messages, so the server opens no
 * port for it. Only the owner's private chat is answered, and only with the fixed commands below: none of them moves
 * money, changes a limit or lifts a pause that was set because the key may be exposed.
 */
const API = 'https://api.telegram.org';
const POLL_SECONDS = 50;
const RETRY_MS = 15_000;
/** Telegram refuses anything over 4,096 characters. */
const MAX_TEXT = 4_000;
/** Commands sent while the agent was down for longer than this are not carried out late. */
const STALE_SECONDS = 10 * 60;

export interface TelegramOptions {
  token: string;
  /** The owner's user id, which is also the id of their private chat with the bot. */
  owner: number;
  answer: (command: string) => string | Promise<string>;
  /** Told once when Telegram stops answering, and once when it is back. */
  onState?: (up: boolean) => void;
  fetch?: typeof fetch;
  now?: () => number;
}

interface Update {
  update_id: number;
  message?: {
    date: number;
    text?: string;
    from?: { id: number };
    chat: { id: number; type: string };
  };
}

export class Telegram {
  private offset = 0;
  private up = true;
  private readonly stopping = new AbortController();

  constructor(private readonly options: TelegramOptions) {}

  async send(text: string): Promise<void> {
    const body = { chat_id: this.options.owner, text: text.slice(0, MAX_TEXT) };
    await this.call('sendMessage', body, 10_000);
  }

  /** Answers commands until `stop`. */
  async listen(): Promise<void> {
    while (!this.stopping.signal.aborted) {
      try {
        await this.poll();
        this.report(true);
      } catch {
        if (this.stopping.signal.aborted) return;
        this.report(false);
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  }

  stop(): void {
    this.stopping.abort();
  }

  async poll(): Promise<void> {
    const updates = (await this.call(
      'getUpdates',
      { offset: this.offset, timeout: POLL_SECONDS, allowed_updates: ['message'] },
      (POLL_SECONDS + 10) * 1_000,
    )) as Update[];
    for (const { update_id, message } of updates) {
      this.offset = update_id + 1;
      if (!message?.text || message.chat.type !== 'private') continue;
      if (message.from?.id !== this.options.owner) continue;
      if (message.date < this.now() / 1_000 - STALE_SECONDS) continue;
      const command = message.text.trim().split(/\s+/)[0]!.toLowerCase().split('@')[0]!;
      await this.send(await this.options.answer(command));
    }
  }

  private call(method: string, body: unknown, timeoutMs: number): Promise<unknown> {
    const { token, fetch: post = fetch } = this.options;
    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(timeoutMs)]);
    return call(post, token, method, body, signal);
  }

  private report(up: boolean): void {
    if (up !== this.up) this.options.onState?.(up);
    this.up = up;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/** The user who sends the bot `/start <code>` in a private chat within `waitMs`, or null. */
export async function ownerOf(
  token: string,
  code: string,
  waitMs: number,
  post: typeof fetch = fetch,
): Promise<number | null> {
  const end = Date.now() + waitMs;
  let offset = 0;
  while (Date.now() < end) {
    const updates = (await call(
      post,
      token,
      'getUpdates',
      { offset, timeout: 20, allowed_updates: ['message'] },
      AbortSignal.timeout(30_000),
    )) as Update[];
    for (const { update_id, message } of updates) {
      offset = update_id + 1;
      if (message?.chat.type === 'private' && message.text?.trim() === `/start ${code}`) {
        return message.from?.id ?? null;
      }
    }
  }
  return null;
}

/** Errors carry the method only: the request URL holds the bot's token. */
async function call(
  post: typeof fetch,
  token: string,
  method: string,
  body: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  let reply: { ok?: boolean; result?: unknown };
  try {
    const response = await post(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    reply = (await response.json()) as typeof reply;
  } catch {
    throw new Error(`telegram ${method} failed`);
  }
  if (!reply.ok) throw new Error(`telegram refused ${method}`);
  return reply.result;
}
