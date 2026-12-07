// ai.js — read a photo of a medicine box with Claude (Anthropic's API): name, strength,
// expiry date, lot, and the codes printed on it. Used when the box's barcode doesn't hold
// the expiry date, or the box has no code the app can read.
//
// Needs ANTHROPIC_API_KEY in the environment; without it the feature is simply off.

const Anthropic = require('@anthropic-ai/sdk').default;

const MODEL = process.env.AI_MODEL || 'claude-opus-5-5';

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

Read only what is actually printed and visible. Leave a field empty rather than guess; the user checks every field before saving.

Expiry date: look for EXP, Exp., Exp. date, EXP:, vervaldatum, houdbaar tot, verw. tot, à utiliser avant, date de péremption, verwendbar bis. It is often printed or blind-embossed (stamped into the cardboard without ink, so only visible as a faint relief) next to the lot number, sometimes on a flap or the bottom of the box. Formats like MM/YYYY, MM-YY, MM.YYYY or YYYY-MM mean the end of that month: give YYYY-MM. Give YYYY-MM-DD only when a day is printed. A two-digit year is 20YY. If some digits are unreadable, leave expiry empty and say so in notes.

Lot: look for Lot, LOT, Ch.-B., Batch, Partij.

CNK: Belgian pharmacy code, 7 digits, usually printed like 1234-567 under a barcode or after "CNK". Give the 7 digits without the dash.`;

let client = null;
const enabled = () => !!process.env.ANTHROPIC_API_KEY;

// image: { mediaType: 'image/jpeg' | 'image/png' | 'image/webp', data: base64 }
async function readPackage(image) {
  if (!enabled()) throw Object.assign(new Error('AI reading is not set up on this server (no ANTHROPIC_API_KEY)'), { status: 503 });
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

module.exports = { readPackage, enabled, MODEL };
