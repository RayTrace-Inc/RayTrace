import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from './redact.mjs';
import { redactSecrets } from '../src/report.mjs';

// A Telegram bot token is used in the Bot API URL, straight after `bot`:
// https://api.telegram.org/bot<token>/sendMessage. There is no word boundary
// between `bot` and the token's digits, so the `\b`-anchored pattern let the
// whole token through, in stored traces and in report text alike.
// Built from parts so this file holds nothing a scanner flags.
const TOKEN = '7123456789' + ':A' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567';
const SECRET_PART = TOKEN.slice(12, 34);

for (const [name, text, expected] of [
  ['a sendMessage call', `curl -s https://api.telegram.org/bot${TOKEN}/sendMessage -d chat_id=42`, 'https://api.telegram.org/bot[REDACTED:telegram_bot_token]/sendMessage'],
  ['a Python f-string URL', `requests.get(f"https://api.telegram.org/bot${TOKEN}/getUpdates")`, 'https://api.telegram.org/bot[REDACTED:telegram_bot_token]/getUpdates'],
  ['a file download URL', `wget https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`, 'https://api.telegram.org/file/bot[REDACTED:telegram_bot_token]/photos/file_1.jpg'],
  ['a URL with no path after the token', `WEBHOOK=https://api.telegram.org/bot${TOKEN}`, 'https://api.telegram.org/bot[REDACTED:telegram_bot_token]'],
]) {
  test(`the token is masked in ${name}, keeping the rest of the URL`, () => {
    const trace = redact(text);
    assert.ok(!trace.text.includes(SECRET_PART), trace.text);
    assert.ok(trace.text.includes(expected), trace.text);
    const report = redactSecrets(text);
    assert.ok(!report.text.includes(SECRET_PART), report.text);
  });
}

test('the bare and named forms are masked as before', () => {
  assert.equal(redact(TOKEN).text, '[REDACTED:telegram_bot_token]');
  assert.equal(redact(`TELEGRAM_TOKEN=${TOKEN}`).text, 'TELEGRAM_TOKEN=[REDACTED:telegram_bot_token]');
  // A name-assignment value with a `bot` prefix is still masked whole, with no stray bracket.
  assert.equal(redact(`BOT_TOKEN=bot${TOKEN}`).text, 'BOT_TOKEN=[REDACTED:secret]');
});

test('only the Telegram URL relaxes the boundary: look-alikes elsewhere stay as they were', () => {
  for (const text of [
    'robot7123456789:Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'https://example.org/bot7123456789:Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'https://api.telegram.org/bot7123456789:Ashort/getMe',
  ]) {
    assert.equal(redact(text).text, text);
  }
});
