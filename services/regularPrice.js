// The regular price past a neighborhood's waitlist (Rishi, Dec 17 2026: "the
// regular rate as you know is $500/mo"), and a second car at half the plan's
// own price. Only on the Upper West Side for now ("do it only for the UWS for
// now"): anywhere else a new plan is the price table's and a second car stays
// $150 a month, even where a neighborhood was opened by hand.
const REGULAR_MONTHLY_CENTS = 50000;
const REGULAR_PRICE_KEYS = new Set(['manhattan-upper-west-side']);

/** Whether this neighborhood (an unlock key) has the regular price past its waitlist. */
function hasRegularPrice(key) {
    return !!key && REGULAR_PRICE_KEYS.has(key);
}

module.exports = { REGULAR_MONTHLY_CENTS, REGULAR_PRICE_KEYS, hasRegularPrice };
