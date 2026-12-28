import { type Logger, type SimVariantDto } from '@mip/core';

const DAY = 86_400_000;
/** The message goes out a little after midnight UTC, when the last exits of the day are stored. */
const AFTER_MIDNIGHT_MS = 5 * 60_000;
const RETRY_MS = 10 * 60_000;
const MAX_ATTEMPTS = 6;
const STATE_DAY = 'daily-report-day';
const STATE_VERDICTS = 'daily-report-verdicts';
const MAX_CHARS = 3_800;

export interface DayFigures {
  /** Per variant at the main delay: trades closed that day and their net result, USD. */
  closed: { variantId: string; trades: number; net: number }[];
  open: number;
  /** Closed that day on all delays, and how many ended without a result. */
  failed: number;
  /** Share of the day the simulator ran, percent. */
  runningPct: number;
  /** Closed trades on assumed fees (all delays). */
  assumedFees: number;
}

const usd = (v: number) => `${v < 0 ? '−' : '+'}$${Math.abs(v).toFixed(2)}`;
const VERDICTS: Record<SimVariantDto['verdict'], string> = {
  insufficient_data: 'not enough data',
  failed: 'failed',
  passed: 'passed',
};
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The day in one message. Verdicts say "advantage not proven" until a variant has passed. */
export function formatDailyReport(
  day: string,
  variants: readonly SimVariantDto[],
  d: DayFigures,
  before: Readonly<Record<string, string>>,
): string {
  const name = (id: string) => {
    const v = variants.find((x) => x.id === id);
    return escape(v ? `${v.id} ${v.name}` : id);
  };
  const total = d.closed.reduce((n, c) => n + c.net, 0);
  const lines = [
    `🧪 <b>Demo trading · ${day} UTC</b>`,
    '<i>Virtual money. Sums over independent virtual accounts, not a portfolio.</i>',
    '',
    `Closed: <b>${d.closed.reduce((n, c) => n + c.trades, 0)}</b> trades, net <b>${usd(total)}</b> (30 s delay) · open now: <b>${d.open}</b>`,
  ];
  for (const c of d.closed) lines.push(`• ${name(c.variantId)}: ${c.trades} trades, ${usd(c.net)}`);
  const changed = variants.filter((v) => before[v.id] !== undefined && before[v.id] !== v.verdict);
  if (changed.length > 0) {
    lines.push('', '<b>Verdicts changed</b>');
    for (const v of changed)
      lines.push(
        `• ${name(v.id)}: ${VERDICTS[before[v.id] as SimVariantDto['verdict']] ?? before[v.id]} → <b>${VERDICTS[v.verdict]}</b>`,
      );
  }
  if (!variants.some((v) => v.verdict === 'passed')) lines.push('', 'Advantage not proven for any variant.');
  const problems: string[] = [];
  if (d.runningPct < 95) problems.push(`the simulator ran ${d.runningPct.toFixed(0)} % of the day`);
  if (d.failed > 0) problems.push(`${d.failed} trades ended without a result`);
  if (d.assumedFees > 0) problems.push(`${d.assumedFees} trades on assumed fees (set SIM_TAKER_FEES)`);
  const stopped = variants.filter((v) => !v.enabled).map((v) => v.id);
  if (stopped.length > 0) problems.push(`stopped: ${stopped.join(', ')}`);
  if (problems.length > 0) lines.push('', '<b>Problems</b>', ...problems.map((p) => `• ${escape(p)}`));
  const text = lines.join('\n');
  // Whole lines only, so no tag is cut in half.
  return text.length <= MAX_CHARS ? text : `${text.slice(0, text.lastIndexOf('\n', MAX_CHARS))}\n…`;
}

export interface DailyReportOptions {
  state: {
    getState(key: string): Promise<string | null>;
    setState(key: string, value: string): Promise<void>;
  };
  variants: () => Promise<SimVariantDto[]>;
  figures: (from: number, to: number) => Promise<DayFigures>;
  send: (html: string) => Promise<void>;
  logger: Logger;
}

/** Sends the report of the last finished UTC day once, also when the PC slept over midnight. */
export class DailyReport {
  readonly #log: Logger;
  #day: string | null = null;
  #attempts = 0;
  #nextAt = 0;

  constructor(private readonly o: DailyReportOptions) {
    this.#log = o.logger.child({ component: 'daily-report' });
  }

  async tick(now: number): Promise<void> {
    if (now < this.#nextAt) return;
    this.#nextAt = now + 60_000;
    const end = Math.floor((now - AFTER_MIDNIGHT_MS) / DAY) * DAY;
    const day = new Date(end - DAY).toISOString().slice(0, 10);
    this.#day ??= await this.o.state.getState(STATE_DAY);
    if (this.#day === null) {
      // First run ever: the day before was not traded.
      await this.#done(day, await this.o.variants());
      return;
    }
    if (this.#day >= day) return;
    try {
      const variants = await this.o.variants();
      const before = JSON.parse((await this.o.state.getState(STATE_VERDICTS)) ?? '{}') as Record<
        string,
        string
      >;
      await this.o.send(formatDailyReport(day, variants, await this.o.figures(end - DAY, end), before));
      await this.#done(day, variants);
      this.#log.info({ day }, 'daily report sent');
    } catch (err) {
      this.#attempts++;
      this.#nextAt = now + RETRY_MS;
      this.#log.warn({ day, attempt: this.#attempts, err: (err as Error).message }, 'daily report not sent');
      if (this.#attempts >= MAX_ATTEMPTS) await this.#done(day, []);
    }
  }

  async #done(day: string, variants: readonly SimVariantDto[]): Promise<void> {
    if (variants.length > 0)
      await this.o.state.setState(
        STATE_VERDICTS,
        JSON.stringify(Object.fromEntries(variants.map((v) => [v.id, v.verdict]))),
      );
    await this.o.state.setState(STATE_DAY, day);
    this.#day = day;
    this.#attempts = 0;
  }
}

/** One silent message to a forum topic. Errors never carry the address, which contains the token. */
export function telegramSender(
  token: string,
  chatId: string,
  topicId: number,
  inner: typeof fetch = fetch,
): (html: string) => Promise<void> {
  return async (html) => {
    let res: Response;
    try {
      res = await inner(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_thread_id: topicId,
          text: html,
          parse_mode: 'HTML',
          disable_notification: true,
          link_preview_options: { is_disabled: true },
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new Error(`Telegram not reachable (${(err as Error).name})`);
    }
    if (res.ok) return;
    const body = (await res.json().catch(() => null)) as { description?: string } | null;
    throw new Error(`Telegram answered ${res.status}: ${body?.description ?? 'no description'}`);
  };
}
