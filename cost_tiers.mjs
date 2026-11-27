// cost_tiers.mjs — cost-tier classification for RAG chunks.
//
// The RAG must understand during retrieval that this is a street
// resource: the person asking is unhoused, likely has no money, no
// insurance, possibly no ID and no phone. Offering a high-cost option
// to someone on the streets is not only useless, it's insulting.
// So every chunk carries a cost tier in chunks.metadata:
//
//   cost_tier: 'free' | 'low-cost' | 'paid' | 'private-pay' | 'unknown'
//   no_id_needed: true        — text says no ID is required
//   no_insurance_needed: true — text says no insurance is required
//   walk_in: true             — text says walk-in / drop-in / no appointment
//
// Classification is pattern matching + per-category defaults — no
// model calls, so it is free and fast for 7,021 chunks, and the same
// function is used by the backfill (backfill_cost_tiers.mjs) and by
// every loader (load_gateway.mjs and the load_*.mjs round loaders),
// so backfilled and newly loaded chunks always agree.
//
// Precedence (first match wins — the expensive reading outranks a
// stray "free" mention, e.g. "feel free to call for pricing"):
//   1. metadata.private_pay === true (82 treatment chunks) → private-pay
//   2. private-pay text ("private-pay", "does not accept Medi-Cal") → private-pay
//   3. paid text (self-pay, out-of-pocket, private insurance, PPO accepted) → paid
//   4. free text (free / no cost / no charge) → free
//   5. low-cost text (sliding scale, Medi-Cal accepted, reduced fare) → low-cost
//   6. per-category default (public programs are free by nature) → free / low-cost
//   7. otherwise → unknown (never guess a paid service is free)
//
// "free" is matched as a whole word with drug-/smoke-/tobacco-/
// alcohol-free stripped first, so "drug-free workplace" does not
// make a chunk free. "PPO" is matched as a whole word too — a naive
// substring match hits "opportunity" and "support" in 2,000+ chunks.

export const COST_TIERS = ['free', 'low-cost', 'paid', 'private-pay', 'unknown'];

// Categories whose services are free by nature: public programs,
// helplines, shelters, food, benefits, government services.
export const FREE_DEFAULT_CATEGORIES = new Set([
  '211-oc',
  'ces-hmis',
  'access-points',
  'food',
  'shelters',
  'complaints',
  'gov-programs',
  'benefits',
  'employment',
  'emergency-cash', // charities/churches giving emergency aid — free to the recipient
  'reentry',
  'veterans',
  'youth',
  'immigrants',
  'dv',
  'housing-listings',
  'housing-policy',
  'legal-criminal',
]);

// Categories where the service itself usually has a small charge
// (bus fare, vet care) even when help is available.
export const LOW_COST_DEFAULT_CATEGORIES = new Set(['transit', 'pets']);

// Everything else (mental-health, harm-reduction, health, and any
// category not listed above) defaults to 'unknown': treatment and
// clinical programs mix public and paid providers, and guessing a
// paid facility is free is the harmful error direction.

const PRIVATE_PAY_TEXT = [
  /private-pay/i,
  /private pay/i,
  /does not accept medi-cal/i,
  /does not accept medicare/i,
  /medi-cal (is )?not accepted/i,
  /medicare (is )?not accepted/i,
];

const PAID_TEXT = [
  /self-pay/i,
  /self pay/i,
  /out-of-pocket/i,
  /out of pocket/i,
  /private insurance/i,
  /accepts?.*\bppo\b/i,
  /\bppo\b.*(accepted|accepts|plans?)/i,
  /cash[- ]?pay/i,
  /fee for service/i,
  /bail bond/i,
];

const FREE_TEXT = [
  /\bfree\b/i,
  /no cost/i,
  /no charge/i,
  /at no cost/i,
  /free of charge/i,
  /no fee/i,
  /complimentary/i,
  /costs? nothing/i,
  /without (any )?cost/i,
];

const LOW_COST_TEXT = [
  /sliding scale/i,
  /sliding fee/i,
  /income-based/i,
  /low[- ]cost/i,
  /reduced (fare|fee|cost|price)/i,
  /medi-cal (accepted|accepts|covered)/i,
  /accepts medi-cal/i,
  /medicaid (accepted|accepts|covered)/i,
  /accepts medicaid/i,
];

const NO_ID_TEXT = [
  /no (id|identification) (required|needed)/i,
  /\bid not required\b/i,
  /identification not required/i,
  /without (an? )?id\b/i,
  /\bno id\b/i,
];

const NO_INSURANCE_TEXT = [
  /no insurance (required|needed)/i,
  /insurance not required/i,
  /without insurance/i,
  /uninsured/i,
  /regardless of insurance/i,
  /\bno insurance\b/i,
];

const WALK_IN_TEXT = [
  /walk[- ]in/i,
  /drop[- ]in/i,
  /no appointment (needed|required)/i,
  /appointments? not (needed|required)/i,
];

function firstMatch(text, patterns) {
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

// "drug-free" / "smoke-free" must not count as free.
function stripFreeCompounds(text) {
  return text.replace(/drug[- ]free|smoke[- ]free|tobacco[- ]free|alcohol[- ]free/gi, '');
}

/**
 * Classify one chunk. Returns { cost_tier, no_id_needed?,
 * no_insurance_needed?, walk_in?, reason } — `reason` names the
 * phrase or default that decided the tier (for spot-checking; it
 * is NOT part of the stored metadata, see costMetadata()).
 *
 * @param {string} text - chunk text
 * @param {string} category - documents.category
 * @param {object} [metadata={}] - existing chunk metadata (private_pay flag)
 * @param {string} [title=''] - document title (often carries "free",
 *   e.g. "free temporary boarding for pets" — matched the same way)
 */
export function classifyChunk(text, category, metadata = {}, title = '') {
  const raw = `${title ? `${title}\n` : ''}${String(text ?? '')}`;
  const clean = stripFreeCompounds(raw);
  const result = {};

  if (metadata && metadata.private_pay === true) {
    result.cost_tier = 'private-pay';
    result.reason = 'metadata.private_pay: true';
  } else {
    const pp = firstMatch(raw, PRIVATE_PAY_TEXT);
    const paid = pp ? null : firstMatch(raw, PAID_TEXT);
    const free = pp || paid ? null : firstMatch(clean, FREE_TEXT);
    const low = pp || paid || free ? null : firstMatch(raw, LOW_COST_TEXT);
    if (pp) {
      result.cost_tier = 'private-pay';
      result.reason = `text: "${pp}"`;
    } else if (paid) {
      result.cost_tier = 'paid';
      result.reason = `text: "${paid}"`;
    } else if (free) {
      result.cost_tier = 'free';
      result.reason = `text: "${free}"`;
    } else if (low) {
      result.cost_tier = 'low-cost';
      result.reason = `text: "${low}"`;
    } else if (FREE_DEFAULT_CATEGORIES.has(category)) {
      result.cost_tier = 'free';
      result.reason = `category default: ${category}`;
    } else if (LOW_COST_DEFAULT_CATEGORIES.has(category)) {
      result.cost_tier = 'low-cost';
      result.reason = `category default: ${category}`;
    } else {
      result.cost_tier = 'unknown';
      result.reason = `no signal; category ${category ?? '(none)'} has no default`;
    }
  }

  // Access flags are independent of the tier — a free shelter can
  // still require ID, and a low-cost clinic can still take walk-ins.
  if (firstMatch(raw, NO_ID_TEXT)) result.no_id_needed = true;
  if (firstMatch(raw, NO_INSURANCE_TEXT)) result.no_insurance_needed = true;
  if (firstMatch(raw, WALK_IN_TEXT)) result.walk_in = true;

  return result;
}

/** The metadata-safe subset of a classifyChunk() result (drops `reason`). */
export function costMetadata(classified) {
  const out = { cost_tier: classified.cost_tier };
  if (classified.no_id_needed) out.no_id_needed = true;
  if (classified.no_insurance_needed) out.no_insurance_needed = true;
  if (classified.walk_in) out.walk_in = true;
  return out;
}
