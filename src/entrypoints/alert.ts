import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { configurationDocument, declaredWebhookFile } from './configuration-schema.js';

// `factory alert <unit>`, run by the alert unit `setup --service` writes when the controller's unit enters `failed`: it reads the reason
// from that unit's own journal and posts it to the webhook the installation declares. Nothing it meets is a failure of its own, because
// an alert that failed its own unit would hide the failure it reports: the command always ends 0, and each reason it could not alert is
// one JSON line on stderr. The webhook URL is the installation's secret, so it never reaches stdout, stderr or the journal.

/** How many lines of the unit's journal are read: the line that names the reason is among its last ones. */
const journalLines = 200;
/** A short timeout: a webhook that does not take the alert quickly is one that did not receive it. */
const postTimeoutMs = 3000;

/** What config.yaml declares: the webhook, no webhook, or one this command cannot read. */
type Webhook = { state: 'declared'; url: string } | { state: 'missing' } | { state: 'unreadable' };
/** The reason the unit failed, as its last journal line with a code states it. */
type Reason = { code: string | null; message: string | null };

/** The one JSON line a failed alert writes: its reason, never the webhook URL. The command still ends 0. */
function reasonLine(code: string, unit: string, message: string): number {
  console.error(JSON.stringify({ code, unit, message }));
  return 0;
}

/**
 * A YAML file of the installation root as a document, or undefined when it is missing, not a regular file or not plain YAML. It is the
 * same tolerance as the installation's own reader, kept here beside the schema: this command runs while the controller is down, and
 * loading the Sandbox and the definition validator to read one field of config.yaml is what it must not do.
 */
async function tolerantDocument(path: string): Promise<unknown> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    return configurationDocument(await readFile(path, 'utf8'));
  } catch {
    // A parser message can quote the offending scalar: nothing of the document is shown.
    return undefined;
  }
}

/** Whether the credential file holds an http(s) URL and nothing else: a blank would make it a header or a second line. */
function isWebhookUrl(value: string): boolean {
  if (value.length > 2048 || /[\s\x00-\x1f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * The webhook of the installation: `alerts.webhookFile` of config.yaml read without validating the rest of the document, since that
 * document may itself be why the controller is down, and the URL from the credential file it names.
 */
async function webhookOf(root: string): Promise<Webhook> {
  const declared = declaredWebhookFile(await tolerantDocument(join(root, 'config.yaml')));
  if (declared === undefined) return { state: 'missing' };
  const value = await readFile(join(root, declared), 'utf8').catch(() => undefined);
  const url = value?.trim();
  return url !== undefined && isWebhookUrl(url) ? { state: 'declared', url } : { state: 'unreadable' };
}

/** The last `journalLines` lines of the unit's user journal, or nothing when journalctl is missing or cannot read it. */
function journalOutput(unit: string): Promise<string> {
  return new Promise(resolve => {
    const child = spawn('journalctl', ['--user', '-u', unit, '-n', String(journalLines), '-o', 'cat'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const output: string[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
    child.once('error', () => resolve(''));
    child.once('close', () => resolve(output.join('')));
  });
}

const jsonObject = (line: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The unit's reason, from the last JSON line of its journal that names a code. Not every line with a code is a refusal, but it is the
 * last one, which is the one that ended the unit; a journal without one still alerts, without a code.
 */
async function reasonOf(unit: string): Promise<Reason> {
  for (const line of (await journalOutput(unit)).split('\n').reverse()) {
    const parsed = jsonObject(line);
    if (typeof parsed?.['code'] !== 'string') continue;
    return { code: parsed['code'], message: typeof parsed['message'] === 'string' ? parsed['message'] : null };
  }
  return { code: null, message: null };
}

/** The `text` of the POST: the unit with the code and the message, which an incoming webhook of Slack shows as it is. */
function alertText(unit: string, { code, message }: Reason): string {
  if (code === null) return `${unit} failed, and its journal ends without a JSON line that names a code.`;
  return `${unit} failed: ${code}${message === null ? '' : `: ${message}`}`;
}

/** Whether the webhook took the alert: a refusal, a timeout and a broken connection are the same, an alert not delivered. */
async function post(url: string, body: unknown): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(postTimeoutMs),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    // Neither the URL nor the failure is shown: both can carry the secret.
    return false;
  }
}

/**
 * `factory alert <unit>`: reports in the installation's webhook why the controller's unit is `failed`. It reads only the installation's
 * files and journal, never the controller, and it always ends 0.
 */
export async function alert(root: string, unit: string): Promise<number> {
  try {
    const webhook = await webhookOf(root);
    if (webhook.state === 'missing')
      return reasonLine('ALERT_WEBHOOK_MISSING', unit, 'config.yaml declares no alerts.webhookFile under credentials/, so the alert has nowhere to go.');
    if (webhook.state === 'unreadable')
      return reasonLine(
        'ALERT_WEBHOOK_UNREADABLE',
        unit,
        'The alerts webhook file under credentials/ is unreadable or holds no http(s) URL, so nothing was sent.',
      );
    const reason = await reasonOf(unit);
    const delivered = await post(webhook.url, { text: alertText(unit, reason), unit, code: reason.code, message: reason.message });
    return delivered ? 0 : reasonLine('ALERT_POST_FAILED', unit, 'The POST to the webhook failed or passed its timeout, so the alert was not delivered.');
  } catch {
    return reasonLine('ALERT_FAILED', unit, 'The alert could not be prepared, so nothing was sent.');
  }
}
