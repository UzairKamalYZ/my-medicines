// ai.js — read a photo of a medicine box with Claude: name, strength, expiry date, lot, and
// the codes printed on it. Used when the box's barcode doesn't hold the expiry date, or the
// box has no code the app can read.
//
// Three ways to reach Claude, whichever is set up (the first wins):
//   CLAUDE_CONFIG            folder (inside the container) holding the server's own Claude Code
//                            login: the host's ~/.claude mounted in. Runs Claude Code on the
//                            account you logged in with `claude` on the server.
//   CLAUDE_CODE_OAUTH_TOKEN  runs Claude Code (`claude -p`, bundled in the image), on your
//                            Claude subscription; the token comes from `claude setup-token`
//   ANTHROPIC_API_KEY        calls Anthropic's API with the SDK, billed as API usage
// With neither, the feature is simply off.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const Anthropic = require('@anthropic-ai/sdk').default;

const MODEL = process.env.AI_MODEL || 'claude-opus-5-5';
const CLAUDE_CONFIG = process.env.CLAUDE_CONFIG || '';
const hostLogin = () => !!CLAUDE_CONFIG && fs.existsSync(path.join(CLAUDE_CONFIG, '.credentials.json'));
const provider = () => (hostLogin() ? 'claude-cli' : process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'claude-code'
  : process.env.ANTHROPIC_API_KEY ? 'api' : null);

const SCHEMA = {
  type: 'object',
  properties: {
    isMedicinePackage: { type: 'boolean', description: 'false if the photo shows no medicine or pharmacy product package' },
    name: { type: 'string', description: 'brand / product name as printed, without strength, e.g. "Dafalgan Forte"; empty if not visible' },
    strength: { type: 'string', description: 'strength as printed, e.g. "1 g" or "1 mg - 2 mg"; empty if not visible' },
    form: { type: 'string', description: 'pharmaceutical form in English, e.g. "tablets", "oral spray"; empty if not visible' },
    packSize: { type: 'string', description: 'pack size as printed, e.g. "30 tablets", "30 ml"; empty if not visible' },
    expiry: { type: 'string', description: 'expiry date as YYYY-MM-DD, or YYYY-MM when only month and year are printed; empty if not readable' },
    expiryAsPrinted: { type: 'string', description: 'the expiry date exactly as printed on the box; empty if not readable' },
    batch: { type: 'string', description: 'lot / batch number; empty if not readable' },
    cnk: { type: 'string', description: 'Belgian CNK code: the 7 digits only (printed like "0894-162"); empty if not visible' },
    gtin: { type: 'string', description: 'EAN/GTIN product barcode number, digits only; empty if not visible' },
    notes: { type: 'string', description: 'one short sentence on anything uncertain (e.g. a digit that is hard to read); empty if nothing' },
  },
  required: ['isMedicinePackage', 'name', 'strength', 'form', 'packSize', 'expiry', 'expiryAsPrinted', 'batch', 'cnk', 'gtin', 'notes'],
  additionalProperties: false,
};

const SYSTEM = `You read photos of medicine packages for a personal medicine-cabinet app, so the user does not have to type what is printed on the box.

Read only what is actually printed and visible; never invent a value that isn't on the box. The user checks every field before saving.

Expiry date: look for EXP, Exp., Exp. date, EXP:, vervaldatum, houdbaar tot, verw. tot, à utiliser avant, date de péremption, verwendbar bis. It is often printed or blind-embossed (stamped into the cardboard without ink, so only visible as a faint relief) next to the lot number, sometimes on a flap or the bottom of the box. Formats like MM/YYYY, MM-YY, MM.YYYY or YYYY-MM mean the end of that month: give YYYY-MM. Give YYYY-MM-DD only when a day is printed. A two-digit year is 20YY. If you can make out the date but some digits are uncertain (faint embossing), still give your best reading in expiry and expiryAsPrinted, and say which digits are uncertain in notes; the user will compare it with the box. Leave expiry empty only when you cannot make out a date at all. The same goes for the lot.

Lot: look for Lot, LOT, Ch.-B., Batch, Partij.

CNK: Belgian pharmacy code, 7 digits, usually printed like 1234-567 under a barcode or after "CNK". Give the 7 digits without the dash.`;

let client = null;
const enabled = () => !!provider();
const fail = (msg, status = 502) => Object.assign(new Error(msg), { status });

// image: { mediaType: 'image/jpeg' | 'image/png' | 'image/webp', data: base64 }
async function readPackage(image) {
  const p = provider();
  if (!p) throw fail('AI reading is not set up on this server (no Claude login, CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY)', 503);
  return p === 'api' ? readWithApi(image) : readWithClaudeCode(image, p === 'claude-cli');
}

// ---------- Claude Code, on the Claude subscription ----------
const CLAUDE_BIN = process.env.CLAUDE_BIN ||
  [path.join(__dirname, 'node_modules', '.bin', 'claude')].find(f => fs.existsSync(f)) || 'claude';

function readWithClaudeCode(image, useHostLogin) {
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[image.mediaType] || 'jpg';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medread-'));
  const photo = `photo.${ext}`;
  fs.writeFileSync(path.join(dir, photo), Buffer.from(image.data, 'base64'));
  // Its own home (the app's user may have none) and no API key, so the subscription token is used
  const home = path.join(os.tmpdir(), 'claude-home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home };
  delete env.ANTHROPIC_API_KEY;
  // The server's own login: Claude Code reads (and refreshes) .credentials.json in this folder
  if (useHostLogin) { env.CLAUDE_CONFIG_DIR = CLAUDE_CONFIG; delete env.CLAUDE_CODE_OAUTH_TOKEN; }
  const args = [
    '-p', `Open the photo ./${photo} with the Read tool and read the medicine package in it.`,
    '--output-format', 'json',
    '--json-schema', JSON.stringify(SCHEMA),
    '--system-prompt', SYSTEM + '\n\nThe photo is the file named in the request: open it with the Read tool, then answer.',
    '--tools', 'Read', '--allowedTools', 'Read',   // it can only look at files in this folder: the photo
    '--no-session-persistence', '--strict-mcp-config', '--disable-slash-commands',
  ];
  if (process.env.AI_MODEL) args.push('--model', process.env.AI_MODEL);
  return new Promise((resolve, reject) => {
    execFile(CLAUDE_BIN, args, { cwd: dir, env, timeout: 120000, maxBuffer: 20e6 }, (err, stdout, stderr) => {
      fs.rm(dir, { recursive: true, force: true }, () => {});
      let out = null;
      try { out = JSON.parse(stdout); } catch { /* not JSON: an error before it started */ }
      if (!out) {
        const detail = (err && err.code === 'ENOENT') ? `Claude Code not found (${CLAUDE_BIN})`
          : (err && err.killed) ? 'Claude Code took too long (over 2 minutes)'
          : (stderr || stdout || (err && err.message) || 'no answer').trim().split('\n').slice(-3).join(' ');
        console.error('[ai] Claude Code failed: ' + detail);
        return reject(fail('Claude Code failed: ' + detail));
      }
      console.log(`[ai] read a photo with Claude Code: ${out.subtype}, ${out.num_turns} turns, ${Math.round((out.duration_ms || 0) / 1000)} s`);
      if (out.is_error || out.subtype !== 'success') {
        const detail = String(out.result || (Array.isArray(out.errors) && out.errors.join(' ')) || out.subtype || 'error');
        console.error('[ai] Claude Code answered with an error: ' + detail);
        return reject(fail(/log ?in|auth|token|401/i.test(detail)
          ? (useHostLogin ? 'Claude Code on the server is not logged in (run `claude` there and log in): '
            : 'Claude Code is not logged in (check CLAUDE_CODE_OAUTH_TOKEN in .env): ') + detail
          : 'Claude Code: ' + detail));
      }
      if (out.structured_output && typeof out.structured_output === 'object') return resolve(out.structured_output);
      try { resolve(JSON.parse(out.result)); } catch { reject(fail('the AI answer could not be read')); }
    });
  });
}

// ---------- Anthropic's API, with an API key ----------
async function readWithApi(image) {
  client ||= new Anthropic();
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',   // a declined request is retried on Anthropic's recommended fallback model
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
          { type: 'text', text: 'Read this medicine package.' },
        ],
      }],
    });
  } catch (e) {
    // The API's own explanation, e.g. "Your credit balance is too low to access the Anthropic API."
    const detail = (e && e.error && e.error.error && e.error.error.message) || (e && e.message) || String(e);
    console.error(`[ai] request failed${e && e.status ? ' (HTTP ' + e.status + ')' : ''}: ${detail}`);
    let msg;
    if (e instanceof Anthropic.AuthenticationError) msg = 'the API key was refused (check ANTHROPIC_API_KEY in .env)';
    else if (e instanceof Anthropic.PermissionDeniedError) msg = 'this API key may not use the model: ' + detail;
    else if (e instanceof Anthropic.RateLimitError) msg = 'too many requests just now, try again in a minute';
    else if (e instanceof Anthropic.APIError && e.status) msg = `Anthropic answered ${e.status}: ${detail}`;
    else if (e instanceof Anthropic.APIConnectionError) msg = 'could not reach the AI service (api.anthropic.com): ' + detail;
    else msg = detail;
    throw Object.assign(new Error(msg), { status: 502 });
  }
  console.log(`[ai] read a photo: stop ${response.stop_reason}, ${response.usage.input_tokens} in / ${response.usage.output_tokens} out tokens`);
  if (response.stop_reason === 'refusal') throw Object.assign(new Error('the AI declined to read this photo'), { status: 422 });
  if (response.stop_reason === 'max_tokens') throw Object.assign(new Error('the AI answer was cut off'), { status: 502 });
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try { return JSON.parse(text); }
  catch { throw Object.assign(new Error('the AI answer could not be read'), { status: 502 }); }
}

module.exports = { readPackage, enabled, provider, MODEL };
