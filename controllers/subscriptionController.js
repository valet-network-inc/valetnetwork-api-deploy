// Subscriptions v2 (2026-08-14): Stripe Billing recurring plans.
//
// Purchase flow (mobile PaymentSheet):
//   POST /create  → Stripe subscription with payment_behavior
//                   'default_incomplete' + expand latest_invoice.payment_intent
//                   (stripe-node v17 / acacia — no confirmation_secret here),
//                   returns the PaymentSheet trio. The local doc sits
//                   'incomplete' until the first invoice settles.
//   webhook invoice.paid → doc flips 'active', user.activeSubscription set.
//   The app polls GET /status/:userId until it sees active.
//
// Cancel keeps the period the customer paid for: cancel_at_period_end on
// Stripe, local flag mirrored, entitlements run to period end, then the
// customer.subscription.deleted webhook closes it out. After that they simply
// pay per-use again.
//
// This file replaced the pre-v2 doorman-referral system (manual off-session
// renewals via an open /process-billing endpoint). None of that survives.

const dotenv = require('dotenv');
dotenv.config({ path: `.env.${process.env.NODE_ENV}` });
const mongoose = require('mongoose');
const Subscription = require('../models/Subscription');
const { adoptFromSubscription } = require('../services/cleaningSchedule');
const User = require('../models/User');
const Order = require('../models/Order');
// Stripe through the shared client so tests can hand it a stub
// (services/stripeClient.js). Null when STRIPE_API_KEY is unset, as before.
const stripeClient = require('../services/stripeClient');
const stripe = () => stripeClient.get();
const { PLANS, OFF_SALE_MESSAGE } = require('../services/subscriptionPlans');
const {
    isEntitled,
    buildStatusPayload,
    getActiveSubscription,
    EXTRA_CAR_TIERS,
    MAX_EXTRA_CARS,
    extraCarAmountCents,
} = require('../services/subscriptionService');
const { ensureExtraCarPriceId } = require('../services/subscriptionPrices');

// The plan's own Stripe item, not the extra-car one (Nov 4 2026): a plan with
// a car added carries two items, and a plan change or an address move must
// reprice the plan, never the car.
const planItemOf = (stripeSub) => {
    const items = (stripeSub && stripeSub.items && stripeSub.items.data) || [];
    return items.find((i) => !(i.metadata && i.metadata.vn === 'extra_car')) || items[0];
};
const {
    findPromo,
    planMismatch,
    applyToFor,
    promoRedemptionBlock,
    describe: describePromo,
    trialLabel,
    isDiscount,
    discountRefusal,
    ensureStripeCoupon,
    countRedemption,
    withFriendDiscount,
} = require('../services/subscriptionPromos');
const {
    getTable,
    areaFor,
    basePrice,
    lowestMonthlyCents,
    weeklyFromMonthly,
    publicPrices,
    contactSalesOf,
    NOT_OFFERED_MESSAGE,
} = require('../services/neighborhoodPricing');
const {
    hasPoint,
    dollars,
    isLocked,
    quotePlan,
    priceSentence,
    checkExpectedAmount,
    resolveStripePrice,
    pricingSnapshot,
} = require('../services/planPricing');
const { buildPriceQuote, shortDate, perUnit } = require('../services/priceQuote');
const { nyClock } = require('../services/nyTime');
const unlocks = require('../services/neighborhoodUnlocks');
const accountLinks = require('../services/accountLinks');

// ---------------------------------------------------------------------------
// Linked accounts (2026-09-23).
//
// A plan held by either of a linked pair covers both (services/accountLinks.js),
// and only the one who holds it controls it. The partner sees it on their own
// Profile, read-only, headed "On [Name]'s plan"; Change plan, Cancel, the fixed
// address and the card stay on the holder's phone.
//
// Nothing below had to learn a new way to find a plan for that. Every route
// that changes, cancels or re-addresses one finds it by `user: userId` and
// proves the caller IS that user (requireSelf in routes/subscription.js —
// /schedule joined /change and /cancel for this), so the partner's own id
// finds nothing and the holder's id is refused to them. What changes is how
// "nothing" is said: a 404 that names whose account the plan is on, instead of
// telling a covered customer they have no plan. The two answers that DO change
// are status (the partner's plan, read-only) and create (no second plan on top
// of the partner's; naming the holder there only ever meets the holder's own
// "you already have a subscription").
// ---------------------------------------------------------------------------

/** "Sam's", or "their" for an account with no first name on it. */
const possessive = (summary) => {
    const name = accountLinks.firstNameOf(summary, '');
    return name ? `${name}'s` : 'their';
};

/**
 * The holder's partner summary when this customer is covered by their linked
 * partner's plan and has none of their own, else null.
 *
 * "None of their own" includes a past_due one. That plan no longer covers
 * them (getHouseholdSubscription looks past it to the partner's), but it is
 * still theirs to fix or cancel, and every route keeps answering about it.
 */
async function partnersPlanHolder(userId) {
    const { sub, heldBy } = await accountLinks.getHouseholdSubscription(userId);
    if (!sub || !heldBy || heldBy === 'self') return null;
    const own = await Subscription.exists({
        user: userId,
        status: { $in: ['active', 'past_due'] },
    });
    return own ? null : heldBy;
}

const onPartnersAccount = (holder) => `That plan is on ${possessive(holder)} account.`;

// What the partner is not shown of the holder's plan: what it costs, when it
// renews, the free-trial block (its card check and promo code), what a cancel
// would refund, what the holder has paid, and when the fixed address last
// moved (the address editor's once-a-month lock). No Stripe id or card detail
// is in buildStatusPayload to begin with.
//
// Nulled rather than deleted. Shipped builds read `hasActiveSubscription` and
// render this as if it were the partner's own plan, and their manage screen
// reads these keys; a null formats as nothing, an absent key can throw.
const PARTNER_HIDDEN_FIELDS = [
    'amountCents',
    'interval',
    'currentPeriodEnd',
    'cancelAtPeriodEnd',
    'homeAddressChangedAt',
    'periodUsageCents',
    'refundIfCancelledCents',
    'promoCode',
    'trial',
    'valueIndicator',
    // Only the holder adds a car (Nov 4 2026); the partner still sees how many.
    'canAddCar',
];

/**
 * The holder's plan as their partner sees it: the tier, the coverage rows
 * (moves this week, today's free park), the cleaning days and the fixed
 * address — the partner's parks are judged against both — and the held-car and
 * key state, since either of them may be the one whose car we are holding.
 */
function forPartner(payload) {
    const out = { ...payload };
    for (const field of PARTNER_HIDDEN_FIELDS) out[field] = null;
    return out;
}

/**
 * GET /status for a customer with no live plan of their own: covered by their
 * linked partner's plan (read-only), or not covered at all.
 */
async function statusWithoutOwnPlan(userId) {
    const { sub, heldBy } = await accountLinks.getHouseholdSubscription(userId);
    if (!sub) {
        // No plan on either account: a plan waiting on a neighborhood, if any.
        return { success: true, hasActiveSubscription: false, subscription: await waitingPlanFor(userId) };
    }
    if (heldBy === 'self') {
        // Went live between the two reads (a webhook landing mid-request).
        return {
            success: true,
            hasActiveSubscription: true,
            subscription: await buildStatusPayload(sub),
        };
    }
    return {
        success: true,
        // True for shipped builds too, which treat the partner as subscribed —
        // correct, their parks are covered.
        hasActiveSubscription: true,
        subscription: forPartner(await buildStatusPayload(sub)),
        heldBy,
        readOnly: true,
    };
}

// A free month needs a card behind it, and an app build that can only open a
// payment sheet cannot save a card without charging something. Stripe's floor
// is 50 cents; a dollar is the same nominal check the away-mode deposit uses,
// and it goes straight back the moment the plan starts.
const TRIAL_CARD_CHECK_CENTS = 100;

// Must match the version paymentController/extensionController use — the
// mobile PaymentSheet's saved-card listing breaks on a mismatch.
const EPHEMERAL_KEY_API_VERSION = '2024-06-20';

// Stripe price ids (catalog lookup keys, and Permanent valet amounts minted on
// demand) are resolved in services/subscriptionPrices.js.

function validateAspSchedule(aspSchedule) {
    if (!aspSchedule || typeof aspSchedule !== 'object') return 'aspSchedule is required';
    const a = aspSchedule.address;
    if (!a || typeof a.lat !== 'number' || typeof a.lng !== 'number' || !a.streetAddress) {
        return 'aspSchedule.address needs streetAddress, lat and lng';
    }
    const k = aspSchedule.keysAt;
    if (k != null && (typeof k !== 'object' || typeof k.lat !== 'number' || typeof k.lng !== 'number' || !k.streetAddress)) {
        return 'aspSchedule.keysAt needs streetAddress, lat and lng';
    }
    const days = aspSchedule.days;
    if (!Array.isArray(days) || days.length < 1 || days.length > 2) {
        return 'aspSchedule.days needs 1 or 2 entries';
    }
    for (const d of days) {
        if (
            !d ||
            !Number.isInteger(d.weekday) || d.weekday < 0 || d.weekday > 6 ||
            !Number.isInteger(d.hour) || d.hour < 0 || d.hour > 23 ||
            !Number.isInteger(d.minute) || d.minute < 0 || d.minute > 59
        ) {
            return 'each schedule day needs weekday 0-6, hour 0-23, minute 0-59';
        }
    }
    return null;
}

function validateAddress(addr, label) {
    if (!addr || typeof addr.lat !== 'number' || typeof addr.lng !== 'number' || !addr.streetAddress) {
        return `${label} needs streetAddress, lat and lng`;
    }
    return null;
}

async function ensureStripeCustomer(user) {
    if (user.stripeCustomerId) {
        try {
            const existing = await stripe().customers.retrieve(user.stripeCustomerId);
            if (!existing.deleted) return user.stripeCustomerId;
        } catch (err) {
            // Stale id (test→live switch etc.) — fall through and recreate.
            console.log('Stripe customer', user.stripeCustomerId, 'not retrievable, recreating');
        }
    }
    const created = await stripe().customers.create({
        metadata: { userId: user._id.toString(), phone: user.phone || '' },
        name: [user.firstName, user.lastName].filter(Boolean).join(' ') || undefined,
        phone: user.phone || undefined,
    });
    await User.findByIdAndUpdate(user._id, { stripeCustomerId: created.id });
    // The caller's copy too: /create asks again for the waitlist's card, and
    // a second ask on a stale copy made a second, empty Stripe customer.
    user.stripeCustomerId = created.id;
    return created.id;
}

// The card already on file for this customer, if any. Parking orders save
// their card off-session, so a customer who has ever paid for a park can
// start a free trial without seeing a payment sheet at all.
async function savedPaymentMethodId(stripeCustomerId) {
    try {
        const customer = await stripe().customers.retrieve(stripeCustomerId);
        const preferred = customer && customer.invoice_settings && customer.invoice_settings.default_payment_method;
        if (preferred) return typeof preferred === 'string' ? preferred : preferred.id;
        const cards = await stripe().paymentMethods.list({
            customer: stripeCustomerId,
            type: 'card',
            limit: 1,
        });
        return cards.data.length ? cards.data[0].id : null;
    } catch (err) {
        console.error('savedPaymentMethodId error:', err.message);
        return null;
    }
}

// A trial subscription has no first payment, so the card arrives through the
// sheet's SetupIntent instead. Stripe attaches it to the customer; this makes
// it the subscription's card so the first real invoice has something to
// charge. Returns true once the plan has a card behind it.
async function ensureTrialPaymentMethod(stripeSub, { sub = null, allowSavedCard = false } = {}) {
    if (!stripe() || !stripeSub) return false;
    if (stripeSub.default_payment_method) return true;
    let pmId = null;
    const psi = stripeSub.pending_setup_intent;
    if (psi && typeof psi === 'object' && psi.status === 'succeeded' && psi.payment_method) {
        pmId = typeof psi.payment_method === 'string' ? psi.payment_method : psi.payment_method.id;
    }
    // The dollar card check: its card is the one the customer just entered.
    if (!pmId && sub && sub.trialDepositPaymentIntentId) {
        try {
            const deposit = await stripe().paymentIntents.retrieve(sub.trialDepositPaymentIntentId);
            if (deposit.status === 'succeeded' && deposit.payment_method) {
                pmId =
                    typeof deposit.payment_method === 'string'
                        ? deposit.payment_method
                        : deposit.payment_method.id;
            }
        } catch (err) {
            console.error('trial deposit lookup failed:', err.message);
        }
    }
    // Falling back to a card on file only makes sense while the customer is
    // still in the purchase they started. A card they save weeks later on
    // some parking order is not them agreeing to a plan. And a purchase that
    // was issued a dollar card check settles ONLY through that check — the
    // whole point of charging the dollar is proving the card can be charged,
    // and a saved card that skipped the check has proven nothing.
    if (!pmId && allowSavedCard && !(sub && sub.trialDepositPaymentIntentId)) {
        const customerId =
            typeof stripeSub.customer === 'string' ? stripeSub.customer : stripeSub.customer && stripeSub.customer.id;
        if (customerId) pmId = await savedPaymentMethodId(customerId);
    }
    if (!pmId) return false;
    try {
        await stripe().subscriptions.update(stripeSub.id, { default_payment_method: pmId });
        stripeSub.default_payment_method = pmId;
        return true;
    } catch (err) {
        console.error('ensureTrialPaymentMethod error:', err.message);
        return false;
    }
}

// The dollar card check goes back as soon as the free month is running. Best
// effort by design: a refund that fails must never stop the plan from
// starting, and the next status call tries again.
async function refundTrialDeposit(sub) {
    if (!stripe() || !sub || !sub.trialDepositPaymentIntentId || sub.trialDepositRefundedAt) return;
    try {
        await stripe().refunds.create({ payment_intent: sub.trialDepositPaymentIntentId });
        sub.trialDepositRefundedAt = new Date();
        await sub.save();
        console.log(`Refunded trial card check for subscription ${sub._id}`);
    } catch (err) {
        // Already refunded on Stripe's side is a success as far as we care.
        if (err && err.code === 'charge_already_refunded') {
            sub.trialDepositRefundedAt = new Date();
            await sub.save();
            return;
        }
        console.error('refundTrialDeposit error:', err.message);
    }
}

// POST /api/subscription/promo  { code, tier, interval, movesPerWeek?, userId?, homeAddress? }
//
// What a code does, before the customer commits to it. The purchase itself
// re-checks everything — this exists so the review screen can say "free until
// September 19, then $50 a month" instead of taking the code on faith.
//
// Clients built for neighborhood pricing ask POST /price instead, which
// answers with the whole review card. This stays for the builds already
// shipped; they send no homeAddress, and get the Brooklyn/Queens price for
// Permanent valet — the same number /plans showed them.
exports.checkPromo = async (req, res) => {
    const { code, tier, interval, movesPerWeek, userId, homeAddress } = req.body || {};
    try {
        const promo = await withFriendDiscount(await findPromo(code), tier, userId);
        if (!promo) {
            return res.status(400).json({ success: false, message: 'That code is not valid.' });
        }
        const blocked = await promoRedemptionBlock(promo, userId);
        if (blocked) {
            return res.status(400).json({ success: false, message: blocked });
        }

        // A code locked to one plan snaps the customer onto that plan rather
        // than turning them away at the last screen.
        const applyTo = applyToFor(promo, { tier, interval, movesPerWeek });
        const mismatch = planMismatch(promo, { tier, interval, movesPerWeek });
        const target = applyTo || { tier, interval, movesPerWeek };
        const table = await getTable();
        const quote = await unlocks.atRegularPrice(
            quotePlan(table, { ...target, homeAddress: hasPoint(homeAddress) ? homeAddress : null }),
            table
        );
        let amountCents;
        if (!quote.error) {
            amountCents = quote.amountCents;
        } else if (quote.code === 'ADDRESS_REQUIRED') {
            amountCents = basePrice(table, target.interval);
        } else {
            return res.status(400).json({ success: false, code: quote.code, message: quote.error });
        }
        const refusal = discountRefusal(promo, amountCents);
        if (refusal) {
            return res.status(400).json({ success: false, message: refusal });
        }

        res.status(200).json({
            success: true,
            promo: describePromo(promo, { amountCents, interval: target.interval }),
            applyTo,
            note: mismatch,
            amountCents,
        });
    } catch (err) {
        console.error('checkPromo error:', err);
        res.status(500).json({ success: false, message: 'Could not check that code', error: err.message });
    }
};

// POST /api/subscription/price
// { tier, interval, movesPerWeek?, address?, promoCode?, userId? }
//
// The review card, priced by the server (services/priceQuote.js). Public: it
// prices a plan and reads a code, and says nothing about anybody's account
// beyond whether a first-plan-only code is still theirs to use.
exports.quotePrice = async (req, res) => {
    try {
        const b = req.body || {};
        const { status, body } = await buildPriceQuote({
            tier: b.tier,
            interval: b.interval,
            movesPerWeek: b.movesPerWeek,
            address: b.address || b.homeAddress,
            promoCode: b.promoCode,
            userId: b.userId,
            waitlistFor: unlocks.waitlistForQuote,
            adjustQuote: unlocks.atRegularPrice,
        });
        res.status(status).json(body);
    } catch (err) {
        console.error('quotePrice error:', err);
        res.status(500).json({ success: false, message: 'Could not price that plan', error: err.message });
    }
};

// GET /api/subscription/neighborhood-prices — the sheet valetnetwork.co/pricing renders.
exports.getNeighborhoodPrices = async (req, res) => {
    try {
        const table = await getTable();
        res.status(200).json({ success: true, ...publicPrices(table) });
    } catch (err) {
        console.error('getNeighborhoodPrices error:', err);
        res.status(500).json({ success: false, message: 'Could not load prices', error: err.message });
    }
};

// GET /api/subscription/plans
//
// Permanent valet is priced by its address, so its amounts here are the
// Brooklyn/Queens price — exactly what an app built before neighborhood
// pricing shows, and right for every customer in those two boroughs — plus
// `fromAmountCents`, the cheapest price anywhere, for the "From $300" label.
// Valet anywhere is no longer sold and is left out.
exports.getPlans = async (req, res) => {
    try {
        const table = await getTable();
        const fromMonthly = lowestMonthlyCents(table);
        const fromWeekly = weeklyFromMonthly(fromMonthly, table);
        const plans = Object.values(PLANS)
            .filter((p) => p.onSale !== false)
            .sort((a, b) => a.rank - b.rank)
            .map((p) => ({
                tier: p.tier,
                name: p.name,
                blurb: p.blurb,
                features: p.features,
                // Per-move plans are bought with quantity = moves/week (1-2);
                // amounts here are PER MOVE for those.
                perMove: !!p.perMove,
                pricedByAddress: !!p.pricedByAddress,
                weekly: p.pricedByAddress
                    ? { amountCents: basePrice(table, 'week'), fromAmountCents: fromWeekly }
                    : { amountCents: p.weekly.amountCents },
                monthly: p.pricedByAddress
                    ? { amountCents: basePrice(table, 'month'), fromAmountCents: fromMonthly }
                    : { amountCents: p.monthly.amountCents },
                ...(p.pricedByAddress ? { fromAmountCents: fromMonthly } : {}),
                // $30/wk ≈ $130/mo vs $100/mo — same ratio on every tier.
                monthlySavesPct: 23,
            }));
        res.status(200).json({
            success: true,
            plans,
            cancelPolicy:
                'Cancel anytime — you are refunded for services not rendered, priced at regular per-park rates.',
            contactSales: contactSalesOf(table),
            neighborhoodPricing: true,
        });
    } catch (err) {
        console.error('getPlans error:', err);
        res.status(500).json({ success: false, message: 'Could not load plans', error: err.message });
    }
};

// A plan choice priced and matched to its Stripe price. street_cleaning is
// priced per weekly move (quantity 1-2); other tiers are flat (quantity 1).
// Permanent valet is priced at its address from the live table, unless `legacy`
// says this is a locked subscription keeping its old catalog price.
async function resolvePlanPurchase(table, choice, { regular = false } = {}) {
    let quote = quotePlan(table, choice);
    if (quote.error) return quote;
    // A new Permanent valet plan, past its neighborhood's waitlist.
    if (regular) quote = await unlocks.atRegularPrice(quote, table);
    return { ...quote, priceId: await resolveStripePrice(quote) };
}

// POST /api/subscription/create
// { userId, tier, interval, movesPerWeek?, aspSchedule, homeAddress?, promoCode?, expectedAmountCents? }
exports.createSubscription = async (req, res) => {
    let {
        userId, tier, interval, aspSchedule, homeAddress, promoCode, movesPerWeek,
        // Newer app builds can present a payment sheet in setup mode, which
        // is what a $0-today trial needs to take a card.
        supportsSetupIntent,
        // The recurring amount the client showed (planPricing.checkExpectedAmount).
        expectedAmountCents,
    } = req.body;

    try {
        // Covered by the plan their linked partner holds. One plan covers the
        // pair, and a second bought on top would be a second bill for the same
        // cover — which is also why linking is refused while both hold one.
        // They can buy their own once they unlink, or once the holder cancels.
        //
        // Asked before anything else, Stripe included: the answer does not
        // depend on it, and nothing about a purchase should start for someone
        // who cannot make one. Their OWN live plan is not this check — that
        // keeps its answer below, and a customer holding one is never told
        // they are on somebody else's.
        //
        // Here a partner's past_due plan counts too. It covers nobody while
        // the card is bouncing, but it is still live: the moment it clears it
        // covers them both again, and a plan bought in the meantime would
        // leave the pair holding two.
        if (mongoose.isValidObjectId(userId)) {
            let holder = await partnersPlanHolder(userId);
            if (!holder) {
                const partner = await accountLinks.partnerOf(userId);
                const live = { $in: ['active', 'past_due'] };
                if (
                    partner &&
                    !(await Subscription.exists({ user: userId, status: live })) &&
                    (await Subscription.exists({ user: partner._id, status: live }))
                ) {
                    holder = partner;
                }
            }
            if (holder) {
                return res.status(409).json({
                    success: false,
                    code: 'ON_PARTNERS_PLAN',
                    message: `You're on ${possessive(holder)} plan.`,
                });
            }
        }

        if (!stripe()) {
            return res.status(503).json({
                success: false,
                message: 'Stripe API key not configured. Payment service unavailable.',
            });
        }
        if (!userId || !tier || !interval) {
            return res.status(400).json({ success: false, message: 'userId, tier and interval are required' });
        }
        // Valet anywhere is no longer sold (Rishi, 2026-10-09). Its current
        // subscribers keep it; nobody new can buy it.
        if (tier === 'valet_anywhere') {
            return res.status(400).json({ success: false, code: 'NOT_ON_SALE', message: OFF_SALE_MESSAGE });
        }
        // Permanent valet is priced by its address, so the address is checked
        // before anything is priced.
        if (tier === 'home_garage') {
            const homeError = validateAddress(homeAddress, 'homeAddress');
            if (homeError) return res.status(400).json({ success: false, message: homeError });
        }
        const table = await getTable();
        // Past a neighborhood's first 10 (its waitlist), a new Permanent
        // valet plan is the regular price (the Upper West Side, for now).
        const quote = await unlocks.atRegularPrice(
            quotePlan(table, {
                tier,
                interval,
                movesPerWeek,
                homeAddress: tier === 'home_garage' ? homeAddress : null,
            }),
            table
        );
        if (quote.error) {
            return res.status(quote.status).json({ success: false, code: quote.code, message: quote.error });
        }
        // Never charge a number the customer was not shown.
        const priceGuard = checkExpectedAmount(table, quote, expectedAmountCents);
        if (priceGuard) return res.status(priceGuard.status).json(priceGuard.body);
        const purchase = { ...quote, priceId: await resolveStripePrice(quote) };

        // A sweep schedule is only asked for on the plan that is sold by the
        // move, where the customer's own days are what the auto-booker runs on.
        //
        // The fixed-garage and valet-anywhere plans invert that (Rishi,
        // 2026-09-02): on those we actively manage the car for as long as it is
        // parked with us, and the cleaning rules come from the spot the VALET
        // put it in rather than from anything the customer typed. A valet is
        // dispatched to move it before that block's sweep, repeatedly, until
        // the customer takes the car back; when it returns to our custody we
        // record wherever it goes next and look after it there. Asking those
        // customers which mornings their street is cleaned would be asking them
        // to do the job they are paying us for.
        //
        // So an absent schedule here is the normal case for those two tiers,
        // not a degraded one. Everything downstream already copes with it:
        // nextAspMove returns null on empty days, adoptFromSubscription bails,
        // and the schedule-driven scheduler skips a subscription with no days.
        // The parked-location dispatch is its own path and does not read this
        // field. PUT /schedule still lets a customer add days by hand.
        const scheduleRequired = !!purchase.plan.perMove;
        if (scheduleRequired || aspSchedule) {
            const scheduleError = validateAspSchedule(aspSchedule);
            if (scheduleError) {
                return res.status(400).json({ success: false, message: scheduleError });
            }
            if (aspSchedule.days.length > purchase.movesPerWeek) {
                return res.status(400).json({
                    success: false,
                    message: `Your plan covers ${purchase.movesPerWeek} move${purchase.movesPerWeek === 1 ? '' : 's'} a week — pick at most that many days.`,
                });
            }
        }
        // The fixed address belongs to exactly one plan.
        //
        // home_garage sells one free park and retrieval a day FROM THAT ADDRESS
        // AND NOWHERE ELSE — evaluateParkCoverage refuses anything beyond
        // HOME_RADIUS_METERS with 'not_at_home_address' — so the address is the
        // product and it is required.
        //
        // valet_anywhere is the plan that has no fixed address; that is exactly
        // what its extra $50 buys. Shipped clients (2.2.0-2.2.2) seed the field
        // from the device's saved Home spot and post it on EVERY tier, so a
        // valet_anywhere buyer today sends an address they never chose and we
        // stored it. Drop it rather than 400 — a shipped client must never be
        // rejected for a field it was always going to send.
        if (tier !== 'home_garage' && homeAddress) {
            homeAddress = undefined;
        }

        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        const existing = await Subscription.findOne({
            user: userId,
            status: { $in: ['active', 'past_due'] },
        });
        if (existing) {
            return res.status(400).json({
                success: false,
                message: 'You already have a subscription. Manage it from your profile.',
            });
        }

        // A previous abandoned purchase leaves an 'incomplete' doc + Stripe
        // subscription. Void it so the retry starts clean.
        const abandoned = await Subscription.find({ user: userId, status: 'incomplete' });
        for (const old of abandoned) {
            if (old.stripeSubscriptionId) {
                try {
                    await stripe().subscriptions.cancel(old.stripeSubscriptionId);
                } catch (err) {
                    // Already canceled/expired on Stripe's side — fine.
                }
            }
            old.status = 'cancelled';
            old.cancelledAt = new Date();
            await old.save();
        }

        const stripeCustomerId = await ensureStripeCustomer(user);
        const priceId = purchase.priceId;

        // Promo codes. A trial code (HANDSFREE) runs as a real Stripe trial
        // so the card is on file when the free month ends; the older
        // env-configured codes stay coupons. Invalid codes are rejected
        // rather than quietly ignored — a customer who typed a code and got
        // charged full price would be right to be angry.
        //
        // A code can also be hung on the account ahead of time
        // (`pendingPromoCode`, set by the campaign tool) so a push can promise
        // a free month to people whose app build makes them hunt for the code
        // field. That one is dropped quietly when it does not fit — the
        // customer picked the plan, and refusing their purchase over a code
        // they never typed would be indefensible. A typed code still wins.
        let discounts;
        let promo = null;
        const typedCode = promoCode ? String(promoCode).trim() : '';
        const accountCode = typedCode ? '' : String(user.pendingPromoCode || '').trim();
        const codeToApply = typedCode || accountCode;
        if (codeToApply) {
            const candidate = await withFriendDiscount(await findPromo(codeToApply), tier, user._id);
            const mismatch = candidate
                ? planMismatch(candidate, {
                      tier,
                      interval,
                      movesPerWeek: purchase.movesPerWeek,
                  })
                : null;
            const blocked =
                candidate && !mismatch ? await promoRedemptionBlock(candidate, user._id) : null;
            // A percent or dollar code that would leave the first bill under
            // a dollar is refused: a free first period has to be a trial.
            const unusable =
                candidate && !mismatch && !blocked ? discountRefusal(candidate, purchase.amountCents) : null;

            let failure = null;
            if (!candidate) failure = { message: 'That code is not valid.' };
            else if (mismatch) failure = { message: mismatch, applyTo: candidate.appliesTo || null };
            else if (blocked) failure = { message: blocked };
            else if (unusable) failure = { message: unusable };

            if (failure) {
                if (typedCode) {
                    return res.status(400).json({ success: false, ...failure });
                }
                console.log(
                    `Account promo ${accountCode} not applied for user ${user._id}: ${failure.message}`
                );
            } else {
                promo = candidate;
                if (promo.kind === 'coupon') discounts = [{ coupon: promo.couponId }];
                if (isDiscount(promo)) discounts = [{ coupon: await ensureStripeCoupon(promo) }];
                if (accountCode) {
                    console.log(`Account promo ${promo.code} applied for user ${user._id}`);
                }
            }
        }
        const isTrial = !!promo && promo.kind === 'free_trial';

        // A referral code is the referrer's phone number. Only the referrer
        // is rewarded, so this customer pays the price.
        if (promo && promo.kind === 'referral' && String(promo.referrer) === String(user._id)) {
            return res.status(400).json({ success: false, message: 'That’s your own code.' });
        }
        const referral = promo && promo.kind === 'referral' ? { userId: promo.referrer, code: promo.code } : null;

        // A Permanent valet neighborhood that hasn't started takes the card
        // and charges nothing until it does (services/neighborhoodUnlocks.js).
        if (purchase.plan.pricedByAddress && purchase.area && purchase.area.key) {
            const state = await unlocks.stateFor(purchase.area.key, table);
            const started = !!(state && state.unlocked && (!state.startsAt || new Date(state.startsAt) <= new Date()));
            if (!started) {
                if (!supportsSetupIntent) {
                    return res.status(426).json({
                        success: false,
                        code: 'UPDATE_REQUIRED',
                        message: 'Update the app to join this neighborhood’s waitlist.',
                    });
                }
                const joined = await unlocks.joinAsSelf({ user, quote: purchase, promo, referral, homeAddress });
                if (joined.error) {
                    return res.status(joined.status || 400).json({ success: false, code: joined.code, message: joined.error });
                }
                const sheet = await unlocks.setupIntentFor(joined.member, user);
                return res.status(201).json({
                    success: true,
                    status: 'waiting',
                    memberId: String(joined.member._id),
                    ...sheet,
                    amountCents: 0,
                    waitlist: await unlocks.waitlistForQuote(purchase),
                });
            }
        }

        const stripeSub = await stripe().subscriptions.create({
            customer: stripeCustomerId,
            items: [{ price: priceId, quantity: purchase.quantity }],
            payment_behavior: 'default_incomplete',
            payment_settings: {
                save_default_payment_method: 'on_subscription',
            },
            ...(isTrial
                ? {
                      trial_period_days: promo.trialDays,
                      // No card by the end of the free month and the plan
                      // simply stops. Nobody gets dunned over a trial.
                      trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
                  }
                : {}),
            ...(discounts ? { discounts } : {}),
            metadata: {
                userId: user._id.toString(),
                tier,
                interval,
                ...(promo ? { promoCode: promo.code } : {}),
                ...(promo && promo.rep ? { repId: String(promo.rep) } : {}),
                ...(referral ? { referredBy: String(referral.userId) } : {}),
            },
            expand: ['latest_invoice.payment_intent', 'pending_setup_intent'],
        });

        const sub = new Subscription({
            user: user._id,
            tier,
            interval,
            status: 'incomplete',
            amountCents: purchase.amountCents,
            movesPerWeek: purchase.movesPerWeek,
            stripeCustomerId,
            stripeSubscriptionId: stripeSub.id,
            stripePriceId: priceId,
            currentPeriodStart: stripeSub.current_period_start
                ? new Date(stripeSub.current_period_start * 1000)
                : undefined,
            currentPeriodEnd: stripeSub.current_period_end
                ? new Date(stripeSub.current_period_end * 1000)
                : undefined,
            ...(aspSchedule
                ? { aspSchedule: { ...aspSchedule, source: aspSchedule.source || 'onboarding' } }
                : {}),
            ...(homeAddress ? { homeAddress } : {}),
            ...(promo ? { promoCode: promo.code } : {}),
            ...(stripeSub.trial_end ? { trialEndsAt: new Date(stripeSub.trial_end * 1000) } : {}),
            pricing: pricingSnapshot(purchase),
            ...(referral ? { referredBy: referral.userId, referralCode: referral.code } : {}),
            // A code that carries a rep credits the sale to them, with the
            // neighborhood's commission as it stands today.
            ...(promo && promo.rep
                ? {
                      rep: promo.rep,
                      ...(typeof purchase.commissionCents === 'number'
                          ? { repCommissionCents: purchase.commissionCents }
                          : {}),
                  }
                : {}),
        });
        await sub.save();

        // The schedule belongs to the person, not to the plan. Someone who
        // subscribes without ever touching the home screen still ends up with
        // a free street-cleaning alarm on the same days — and it keeps firing
        // if they later cancel.
        await adoptFromSubscription(userId, sub.aspSchedule);

        const invoice = stripeSub.latest_invoice;
        const paymentIntent = invoice && typeof invoice === 'object' ? invoice.payment_intent : null;

        // A trial charges nothing today, so there is no first invoice to
        // confirm — but the free month starts ONLY once a real dollar has
        // cleared and been refunded. Every redemption goes through the same
        // door, saved card or not: a card that cannot carry $1 today is a
        // card that will not carry $50 on day 30, and a plan that starts on
        // an unproven card converts into a dunning email instead of revenue.
        // (Rishi's call, 2026-08-23 — the $0 SetupIntent path and the silent
        // card-on-file start are gone on purpose.)
        if (isTrial) {
            const trialPayload = {
                code: promo.code,
                headline: promo.headline,
                detail: promo.detail,
                endsAt: sub.trialEndsAt || null,
                thenCents: purchase.amountCents,
                thenInterval: interval,
            };
            const trialEphemeralKey = await stripe().ephemeralKeys.create(
                { customer: stripeCustomerId },
                { apiVersion: EPHEMERAL_KEY_API_VERSION }
            );

            // The card is verified with a dollar that comes straight back
            // once the plan is running. The sheet's Apple Pay works on this
            // unchanged, and a saved card is one tap in the same sheet.
            const deposit = await stripe().paymentIntents.create({
                amount: TRIAL_CARD_CHECK_CENTS,
                currency: 'usd',
                automatic_payment_methods: { enabled: true },
                customer: stripeCustomerId,
                setup_future_usage: 'off_session',
                description: `${promo.code} — card check, refunded when your ${trialLabel(promo)} starts`,
                metadata: {
                    // The webhook keys off this: a card check must never fall
                    // through to the order/guest payment matchers.
                    purpose: 'trial_card_check',
                    userId: user._id.toString(),
                    subscriptionId: sub._id.toString(),
                    promoCode: promo.code,
                },
            });
            sub.trialDepositPaymentIntentId = deposit.id;
            await sub.save();

            return res.status(201).json({
                success: true,
                status: 'incomplete',
                mode: 'card_check',
                subscriptionId: sub._id,
                stripeSubscriptionId: stripeSub.id,
                clientSecret: deposit.client_secret,
                customerId: stripeCustomerId,
                customerEphemeralKeySecret: trialEphemeralKey.secret,
                amountCents: TRIAL_CARD_CHECK_CENTS,
                cardCheckCents: TRIAL_CARD_CHECK_CENTS,
                trial: trialPayload,
            });
        }

        // A fully-discounted (or otherwise $0) first invoice settles with no
        // PaymentIntent and the subscription is already active — no sheet to
        // present. Activate locally right away rather than waiting on the
        // webhook.
        if (!paymentIntent) {
            if (stripeSub.status === 'active' || stripeSub.status === 'trialing') {
                await activateLocal(sub, invoice && typeof invoice === 'object' ? invoice : null, stripeSub);
                return res.status(201).json({
                    success: true,
                    status: 'active',
                    noPaymentNeeded: true,
                    subscription: await buildStatusPayload(sub),
                });
            }
            return res.status(500).json({
                success: false,
                message: `Subscription created but no payment intent available (status ${stripeSub.status})`,
            });
        }

        const ephemeralKey = await stripe().ephemeralKeys.create(
            { customer: stripeCustomerId },
            { apiVersion: EPHEMERAL_KEY_API_VERSION }
        );

        res.status(201).json({
            success: true,
            status: 'incomplete',
            subscriptionId: sub._id,
            stripeSubscriptionId: stripeSub.id,
            clientSecret: paymentIntent.client_secret,
            customerId: stripeCustomerId,
            customerEphemeralKeySecret: ephemeralKey.secret,
            amountCents: purchase.amountCents,
        });
    } catch (err) {
        console.error('createSubscription error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to create subscription',
            error: err.message,
        });
    }
};

// GET /api/subscription/status/:userId
/**
 * A self-signup waiting on a locked neighborhood has no Subscription yet,
 * only its unlock member. /status reports it as a waiting plan so the clients
 * can show it, and checks Stripe for a card saved a moment ago rather than
 * waiting on the webhook. Null when there is nothing waiting.
 */
async function waitingPlanFor(userId) {
    let member = await unlocks.liveMemberFor(userId);
    if (!member || member.source !== 'self') return null;
    if (member.status === 'pending_card' && member.setupIntentId && stripe()) {
        try {
            member = await unlocks.confirmCard(member);
        } catch (err) {
            console.error('status: waiting card check failed:', err.message);
        }
    }
    if (!member || !['waiting', 'scheduled', 'starting'].includes(member.status)) return null;
    const view = await unlocks.memberView(member);
    return {
        status: 'waiting',
        tier: member.plan.tier,
        interval: member.plan.interval,
        amountCents: member.plan.amountCents,
        homeAddress: member.homeAddress,
        neighborhood: member.neighborhoodName,
        memberId: String(member._id),
        startsAt: view.startsAt,
        firstChargeCents: view.price.firstChargeCents,
        freeDays: view.price.freeDays,
        introCents: view.price.introCents,
        introMonths: view.price.introMonths,
        priceLabel: view.price.label,
        // As the neighborhood stands: /park's plan page shows the start date
        // once it has unlocked. status 'waiting' already says the plan isn't live.
        unlock: view.unlock,
        waitlist: view,
    };
}

exports.getSubscriptionStatus = async (req, res) => {
    const { userId } = req.params;
    try {
        const sub = await Subscription.findOne({
            user: userId,
            status: { $in: ['active', 'past_due', 'incomplete'] },
        }).sort({ createdAt: -1 });

        // No plan of their own — possibly covered by their linked partner's.
        if (!sub) {
            return res.status(200).json(await statusWithoutOwnPlan(userId));
        }

        // An incomplete doc can be waiting on webhook delivery — reconcile
        // against Stripe so the post-purchase poll converges fast.
        if (sub.status === 'incomplete' && stripe() && sub.stripeSubscriptionId) {
            try {
                const stripeSub = await stripe().subscriptions.retrieve(sub.stripeSubscriptionId, {
                    expand: ['pending_setup_intent'],
                });
                if (stripeSub.status === 'trialing') {
                    // A free month only starts once there is a card behind
                    // it — otherwise an abandoned payment sheet would hand
                    // out a month of valet service and no way to convert it.
                    const ready = await ensureTrialPaymentMethod(stripeSub, {
                        sub,
                        allowSavedCard:
                            !!sub.createdAt && Date.now() - sub.createdAt.getTime() < 24 * 60 * 60 * 1000,
                    });
                    if (ready) {
                        await activateLocal(sub, null, stripeSub);
                        await refundTrialDeposit(sub);
                    }
                } else if (stripeSub.status === 'active') {
                    await activateLocal(sub, null, stripeSub);
                } else if (['canceled', 'incomplete_expired'].includes(stripeSub.status)) {
                    sub.status = 'cancelled';
                    sub.cancelledAt = new Date();
                    await sub.save();
                }
            } catch (err) {
                console.error('status reconcile error:', err.message);
            }
        }

        // Still not live: an abandoned purchase, or one Stripe has since
        // expired. It must not hide the partner's plan — a partner who once
        // opened the payment sheet and walked away is still covered by it.
        if (!['active', 'past_due'].includes(sub.status)) {
            return res.status(200).json(await statusWithoutOwnPlan(userId));
        }

        res.status(200).json({
            success: true,
            hasActiveSubscription: isEntitled(sub),
            subscription: await buildStatusPayload(sub),
        });
    } catch (err) {
        console.error('getSubscriptionStatus error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to get subscription status',
            error: err.message,
        });
    }
};

// Usage inside the current billing period, priced at per-use rates.
async function periodUsageCents(sub) {
    const agg = await Order.aggregate([
        {
            $match: {
                coveredBySubscription: sub._id,
                status: { $ne: 'cancelled' },
                ...(sub.currentPeriodStart ? { createdAt: { $gte: sub.currentPeriodStart } } : {}),
            },
        },
        { $group: { _id: null, cents: { $sum: { $ifNull: ['$listPriceCents', 0] } } } },
    ]);
    return agg.length ? agg[0].cents : 0;
}

// POST /api/subscription/cancel  { userId }
//
// Cancel is IMMEDIATE and refunds services not rendered: the customer keeps
// paying only for what they actually used, priced at per-use rates, and the
// rest of the period's payment goes back to their card. ($300 plan, 5 daily
// park-and-retrievals used, cancel → $65 kept, $235 refunded.)
/* ----------------------------------------------------------------------------
 * A second (or third) car on the plan
 *
 * Rishi, Nov 4 2026: "if an account is on a plan, and another account is added
 * to the plan, an additional car on the plan is another $150/mo." Only the
 * holder changes the plan. The extra cars bill as one more Stripe item on the
 * plan's subscription (quantity = extra cars, metadata vn: 'extra_car'),
 * prorated: adding one charges the rest of this period now (and refuses on a
 * declined card), taking one off credits the next bill. Coverage counts them
 * through subscriptionService.carsOnPlan.
 * ------------------------------------------------------------------------- */

/** The caller's own plan, or a 403 (a linked partner's plan) / 404 sent. */
async function holderPlanOrRefuse(userId, res) {
    const sub = await getActiveSubscription(userId);
    if (sub) return sub;
    let household = null;
    try {
        household = await require('../services/accountLinks').getHouseholdSubscription(userId);
    } catch (_) {
        household = null;
    }
    res.status(household ? 403 : 404).json({
        success: false,
        code: household ? 'not_plan_holder' : 'no_plan',
        message: household
            ? 'Only the person who holds the plan can add or take off a car.'
            : 'There is no plan on this account.',
    });
    return null;
}

// POST /api/subscription/extra-car  { userId }
exports.addExtraCar = async (req, res) => {
    try {
        const { userId } = req.body || {};
        const sub = await holderPlanOrRefuse(userId, res);
        if (!sub) return undefined;
        if (!EXTRA_CAR_TIERS.has(sub.tier)) {
            return res.status(400).json({
                success: false,
                code: 'per_move_plan',
                message: 'A second car goes on Permanent valet. Street cleaning is bought by the move.',
            });
        }
        const current = sub.extraCars || 0;
        if (current >= MAX_EXTRA_CARS) {
            return res.status(400).json({
                success: false,
                code: 'max_cars',
                message: `This plan already covers ${1 + MAX_EXTRA_CARS} cars.`,
            });
        }
        if (!sub.stripeSubscriptionId) {
            return res.status(409).json({
                success: false,
                code: 'not_billed_here',
                message: "This plan isn't billed in the app. Message us and we'll add the car.",
            });
        }
        if (!stripe()) return res.status(503).json({ success: false, message: 'Payment service unavailable' });

        const amountCents = await extraCarAmountCents(sub);
        const next = current + 1;
        if (sub.extraCarStripeItemId) {
            await stripe().subscriptionItems.update(sub.extraCarStripeItemId, {
                quantity: next,
                proration_behavior: 'always_invoice',
                payment_behavior: 'error_if_incomplete',
            });
        } else {
            const priceId = await ensureExtraCarPriceId(sub.interval === 'week' ? 'week' : 'month', amountCents);
            const item = await stripe().subscriptionItems.create({
                subscription: sub.stripeSubscriptionId,
                price: priceId,
                quantity: 1,
                proration_behavior: 'always_invoice',
                payment_behavior: 'error_if_incomplete',
                metadata: { vn: 'extra_car' },
            });
            sub.extraCarStripeItemId = item.id;
        }
        sub.extraCars = next;
        sub.extraCarAmountCents = amountCents;
        await sub.save();
        return res.status(200).json({ success: true, subscription: await buildStatusPayload(sub) });
    } catch (err) {
        const declined = !!err && (err.type === 'StripeCardError' || err.code === 'card_declined');
        console.error('addExtraCar error:', err && err.message);
        return res.status(declined ? 402 : 500).json({
            success: false,
            code: declined ? 'card_declined' : 'error',
            message: declined ? 'Your card was declined, so the car was not added.' : 'Could not add the car. Try again.',
        });
    }
};

// POST /api/subscription/extra-car/remove  { userId }
exports.removeExtraCar = async (req, res) => {
    try {
        const { userId } = req.body || {};
        const sub = await holderPlanOrRefuse(userId, res);
        if (!sub) return undefined;
        const current = sub.extraCars || 0;
        if (current < 1) {
            return res.status(400).json({ success: false, code: 'no_extra_car', message: 'There is no extra car on this plan.' });
        }
        if (sub.extraCarStripeItemId) {
            if (!stripe()) return res.status(503).json({ success: false, message: 'Payment service unavailable' });
            if (current === 1) {
                await stripe().subscriptionItems.del(sub.extraCarStripeItemId, { proration_behavior: 'create_prorations' });
            } else {
                await stripe().subscriptionItems.update(sub.extraCarStripeItemId, {
                    quantity: current - 1,
                    proration_behavior: 'create_prorations',
                });
            }
        }
        sub.extraCars = current - 1;
        if (!sub.extraCars) sub.extraCarStripeItemId = undefined;
        await sub.save();
        return res.status(200).json({ success: true, subscription: await buildStatusPayload(sub) });
    } catch (err) {
        console.error('removeExtraCar error:', err && err.message);
        return res.status(500).json({ success: false, message: 'Could not take the car off. Try again.' });
    }
};

exports.cancelSubscription = async (req, res) => {
    const { userId } = req.body;
    try {
        const sub = await Subscription.findOne({
            user: userId,
            status: { $in: ['active', 'past_due'] },
        });
        if (!sub) {
            // A linked partner is covered by the plan but does not hold it.
            // Cancelling it is the holder's call, from the holder's phone.
            const holder = await partnersPlanHolder(userId);
            return res.status(404).json({
                success: false,
                message: holder ? onPartnersAccount(holder) : 'No subscription to cancel',
            });
        }

        const usedCents = await periodUsageCents(sub);
        // Cancelling inside a free month refunds nothing because nothing was
        // ever charged — the customer simply stops here.
        const inTrial = !!(sub.trialEndsAt && Date.now() < sub.trialEndsAt.getTime());

        // What the customer ACTUALLY paid for the period being cancelled — not
        // the plan's list price. Those two come apart routinely: a suspended
        // street-cleaning day used to post a Stripe balance credit (stopped
        // 2026-10-09), so the period's invoice settled below sticker, and a
        // mid-period plan change bills a
        // separate proration invoice on top of the renewal one. Refunding
        // against the sticker was wrong in both directions: it refused the
        // refund outright when the invoice came in under list (a $50/mo
        // subscriber credited $12.50 for a suspended sweep cancelled with a
        // clean-looking message and got $0 of the $37.50 they were owed), and
        // it handed back more than was ever collected when usage was low.
        let collectedCents = null; // null = could not ask Stripe; fall back to list price
        let refundable = []; // { paymentIntentId, amountCents } for this period, newest first
        if (stripe() && sub.stripeSubscriptionId && !inTrial) {
            try {
                const invoices = await stripe().invoices.list({
                    subscription: sub.stripeSubscriptionId,
                    status: 'paid',
                    limit: 12,
                });
                const all = invoices.data || [];
                // Everything settled since this period opened: the renewal
                // invoice plus any proration invoice a plan change added. A
                // minute of slack because Stripe stamps the renewal invoice a
                // beat after the period boundary.
                const startMs = sub.currentPeriodStart
                    ? sub.currentPeriodStart.getTime() - 60000
                    : null;
                let periodInvoices = startMs
                    ? all.filter((inv) => (inv.created || 0) * 1000 >= startMs)
                    : [];
                // No period stamp on file, or nothing invoiced since it — fall
                // back to the newest paid invoice, which is what this did before.
                if (!periodInvoices.length) periodInvoices = all.slice(0, 1);

                collectedCents = periodInvoices.reduce((s, inv) => s + (inv.amount_paid || 0), 0);
                refundable = periodInvoices
                    .map((inv) => ({
                        paymentIntentId:
                            typeof inv.payment_intent === 'string'
                                ? inv.payment_intent
                                : inv.payment_intent && inv.payment_intent.id,
                        amountCents: inv.amount_paid || 0,
                    }))
                    .filter((t) => t.paymentIntentId && t.amountCents > 0);
            } catch (listErr) {
                // Stripe unreachable. The customer asked to cancel, so cancel —
                // falling back to the list-price figure beats stranding them on
                // a live subscription.
                console.error('Cancel invoice lookup failed:', listErr.message);
            }
        }

        const paidCents = collectedCents !== null ? collectedCents : sub.amountCents || 0;
        const refundCents = inTrial ? 0 : Math.max(0, paidCents - usedCents);

        let refund = { requestedCents: refundCents, paidCents, status: 'none' };
        if (stripe() && sub.stripeSubscriptionId) {
            // Refund against the period's paid invoices, then cancel at Stripe.
            if (refundCents > 0) {
                if (!refundable.length) {
                    refund.status = 'failed';
                    refund.error = 'No refundable payment found for this period';
                } else {
                    // Spread it across the invoices that actually took money
                    // this period: after a plan change the period's cash sits
                    // on two payment intents, not one.
                    let remaining = refundCents;
                    let refundedCents = 0;
                    for (const target of refundable) {
                        if (remaining <= 0) break;
                        const amount = Math.min(remaining, target.amountCents);
                        try {
                            await stripe().refunds.create({
                                payment_intent: target.paymentIntentId,
                                amount,
                            });
                            remaining -= amount;
                            refundedCents += amount;
                        } catch (refundErr) {
                            console.error('Cancel refund failed:', refundErr.message);
                            refund.error = refundErr.message;
                        }
                    }
                    refund.refundedCents = refundedCents;
                    refund.status = refundedCents > 0 ? 'refunded' : 'failed';
                    // Part of it stuck. Say so rather than let the total read as paid.
                    if (remaining > 0 && refundedCents > 0) refund.shortfallCents = remaining;
                }
            }
            try {
                await stripe().subscriptions.cancel(sub.stripeSubscriptionId);
            } catch (cancelErr) {
                // Already canceled at Stripe is fine; anything else is logged
                // but the local cancel still proceeds (webhook would confirm).
                console.error('Stripe cancel error:', cancelErr.message);
            }
        }

        // A card check that never made it back goes back now.
        await refundTrialDeposit(sub);

        sub.status = 'cancelled';
        sub.cancelledAt = new Date();
        await sub.save();
        await User.findOneAndUpdate(
            { _id: sub.user, activeSubscription: sub._id },
            { $unset: { activeSubscription: 1 } }
        );

        res.status(200).json({
            success: true,
            message:
                refund.status === 'refunded'
                    ? `Cancelled — $${(
                          (refund.refundedCents || refundCents) / 100
                      ).toFixed(2)} is on its way back to your card.`
                    : // A refund we could not put through must never read as a
                      // clean cancel — the customer is owed money and only this
                      // message tells them (the iOS app shows nothing else).
                      refund.status === 'failed'
                    ? `Cancelled — but the $${(refundCents / 100).toFixed(
                          2
                      )} we owe you back did not go through. Tap Help and we will send it.`
                    : inTrial
                    ? `Cancelled — your ${trialLabel(sub.promoCode)} ends here and your card was never charged.`
                    : 'Cancelled. You pay regular rates per park from now on.',
            usedCents,
            refund,
        });
    } catch (err) {
        console.error('cancelSubscription error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to cancel subscription',
            error: err.message,
        });
    }
};

// POST /api/subscription/change
// { userId, tier, interval, movesPerWeek?, homeAddress?, expectedAmountCents? }
//
// Seamless upgrade/downgrade: swaps the Stripe price in place with immediate
// proration (the saved card is charged or credited the difference), then
// mirrors the new plan locally. No new payment sheet needed.
//
// Pricing (2026-10-09): a subscription sold before neighborhood pricing is
// locked in. Switching its interval within the same tier keeps the old
// catalog price ($250/$75 Permanent valet). Switching to a different tier is a
// new plan at today's prices, and from then on it is a new-price
// subscription. Nobody can switch INTO Valet anywhere; a Valet anywhere
// subscriber can still switch its interval at the old price.
exports.changePlan = async (req, res) => {
    const { userId, tier, interval, movesPerWeek, homeAddress, expectedAmountCents } = req.body;
    try {
        const sub = await Subscription.findOne({
            user: userId,
            status: { $in: ['active', 'past_due'] },
        });
        if (!sub) {
            // Same as cancel: a plan is changed by whoever holds it. The
            // upgrade it would bill lands on the holder's card.
            const holder = await partnersPlanHolder(userId);
            return res.status(404).json({
                success: false,
                message: holder ? onPartnersAccount(holder) : 'No subscription to change',
            });
        }

        // Switching plans mid-trial would move the free month onto a more
        // expensive plan for nothing. The free month runs on the plan it was
        // given for; after that everything is changeable as normal.
        if (sub.trialEndsAt && Date.now() < sub.trialEndsAt.getTime()) {
            const when = sub.trialEndsAt.toLocaleDateString('en-US', {
                timeZone: 'America/New_York',
                month: 'long',
                day: 'numeric',
            });
            return res.status(400).json({
                success: false,
                message: `Your ${trialLabel(sub.promoCode)} is running — you can switch plans from ${when}.`,
            });
        }

        if (!stripe()) {
            return res.status(503).json({ success: false, message: 'Payment service unavailable' });
        }

        const targetTier = tier || sub.tier;
        if (targetTier === 'valet_anywhere' && sub.tier !== 'valet_anywhere') {
            return res.status(400).json({ success: false, code: 'NOT_ON_SALE', message: OFF_SALE_MESSAGE });
        }

        // Moving into Permanent valet needs the fixed spot.
        if (targetTier === 'home_garage' && !sub.homeAddress?.streetAddress && !homeAddress) {
            const homeError = validateAddress(homeAddress, 'homeAddress');
            return res.status(400).json({ success: false, message: homeError });
        }
        if (homeAddress) {
            const homeError = validateAddress(homeAddress, 'homeAddress');
            if (homeError) return res.status(400).json({ success: false, message: homeError });
        }

        const sameTier = targetTier === sub.tier;
        const legacy = sameTier && (isLocked(sub) || sub.tier === 'valet_anywhere');
        const spot =
            homeAddress ||
            (sub.homeAddress && hasPoint(sub.homeAddress)
                ? { streetAddress: sub.homeAddress.streetAddress, lat: sub.homeAddress.lat, lng: sub.homeAddress.lng }
                : null);
        const table = await getTable();
        const purchase = await resolvePlanPurchase(
            table,
            {
                tier: targetTier,
                interval: interval || sub.interval,
                movesPerWeek: movesPerWeek ?? sub.movesPerWeek,
                homeAddress: targetTier === 'home_garage' ? spot : null,
                legacy,
            },
            // Into Permanent valet from another plan: a new plan there.
            { regular: targetTier !== sub.tier }
        );
        if (purchase.error) {
            return res.status(purchase.status).json({ success: false, code: purchase.code, message: purchase.error });
        }
        const priceGuard = checkExpectedAmount(table, purchase, expectedAmountCents, { action: 'switch plans' });
        if (priceGuard) return res.status(priceGuard.status).json(priceGuard.body);
        // An extra car (Nov 4 2026) only rides the flat plans, and Stripe
        // keeps every item of a subscription on one billing interval.
        if ((sub.extraCars || 0) > 0 && (!EXTRA_CAR_TIERS.has(targetTier) || (interval && interval !== sub.interval))) {
            return res.status(400).json({
                success: false,
                code: 'extra_car_on_plan',
                message: 'Take the extra car off the plan first, then switch.',
            });
        }
        // Schedule can't exceed the new plan's weekly moves.
        if ((sub.aspSchedule?.days?.length || 0) > purchase.movesPerWeek) {
            return res.status(400).json({
                success: false,
                message: `Your schedule has ${sub.aspSchedule.days.length} days but the new plan covers ${purchase.movesPerWeek}/week — trim the schedule first.`,
            });
        }

        const stripeSub = await stripe().subscriptions.retrieve(sub.stripeSubscriptionId);
        const itemId = planItemOf(stripeSub).id;
        const updated = await stripe().subscriptions.update(sub.stripeSubscriptionId, {
            items: [{ id: itemId, price: purchase.priceId, quantity: purchase.quantity }],
            proration_behavior: 'always_invoice',
            payment_behavior: 'allow_incomplete',
            metadata: { userId: String(sub.user), tier: targetTier, interval: interval || sub.interval },
        });

        sub.tier = targetTier;
        sub.interval = interval || sub.interval;
        sub.amountCents = purchase.amountCents;
        sub.movesPerWeek = purchase.movesPerWeek;
        sub.stripePriceId = purchase.priceId;
        // The Stripe item now carries this price, settled by proration, so a
        // price that was waiting for the next bill is superseded.
        sub.pendingAmountCents = undefined;
        sub.pendingAmountFrom = undefined;
        if (!purchase.legacy) sub.pricing = pricingSnapshot(purchase);
        if (homeAddress) {
            sub.homeAddress = homeAddress;
            sub.homeAddressChangedAt = sub.homeAddressChangedAt || new Date();
        }
        if (updated.current_period_end) {
            sub.currentPeriodEnd = new Date(updated.current_period_end * 1000);
        }
        if (updated.current_period_start) {
            sub.currentPeriodStart = new Date(updated.current_period_start * 1000);
        }
        await sub.save();

        res.status(200).json({
            success: true,
            message: 'Plan updated — the difference is settled on your card automatically.',
            subscription: await buildStatusPayload(sub),
        });
    } catch (err) {
        console.error('changePlan error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to change plan',
            error: err.message,
        });
    }
};

// What moving a Permanent valet subscription to `homeAddress` does to its price.
// Shared by PUT /schedule (which acts on it) and POST /move-preview (which
// only shows it), so the price the customer sees before saving is the one
// saving applies.
//
//   { offered: false }                         not offered at the address
//   { offered: true, locked: true }            sold before neighborhood pricing: price untouched
//   { offered: true, locked: false, quote, nextBaseCents, priceChanges, inTrial, effectiveFrom }
function movePricing(table, sub, homeAddress, now = new Date()) {
    const area = areaFor(table, homeAddress);
    if (!area) return { offered: false, area: null };
    const label = { borough: area.borough, neighborhood: area.neighborhood, label: area.label };
    if (isLocked(sub)) return { offered: true, locked: true, area: label };
    let quote = quotePlan(table, { tier: 'home_garage', interval: sub.interval, homeAddress });
    // A plan sold at the regular price, past its neighborhood's waitlist (the
    // Upper West Side, for now), keeps it when the car's home moves: a move
    // never takes it under $500.
    const regular = unlocks.regularCents(sub.interval, table);
    const listed = sub.pricing && sub.pricing.listAmountCents;
    const soldRegular = listed === regular && unlocks.hasRegularPrice(sub.pricing.neighborhoodKey);
    if (!quote.error && soldRegular && quote.amountCents < regular) {
        quote = { ...quote, unitAmountCents: regular, amountCents: regular, regular: true };
    }
    // The amount the next bill would carry if they stayed put: a price an
    // earlier move left waiting, or what they pay now.
    const nextBaseCents = sub.pendingAmountCents ?? sub.amountCents;
    const inTrial = !!(sub.trialEndsAt && now.getTime() < sub.trialEndsAt.getTime());
    return {
        offered: true,
        locked: false,
        area: label,
        quote,
        nextBaseCents,
        priceChanges: quote.amountCents !== nextBaseCents,
        inTrial,
        // Nothing has been charged inside a trial, so the new price is simply
        // the price the trial converts at.
        effectiveFrom: inTrial ? sub.trialEndsAt : sub.currentPeriodEnd || null,
    };
}

// The sentence under the new price, before Save and after it (NewMove:
// "From your next bill on Nov 9. Until then you pay $525/mo.").
function moveNote(sub, move) {
    const unit = perUnit(sub.interval);
    if (!move.priceChanges || move.locked) {
        return `Your price stays ${dollars(move.locked ? sub.amountCents : move.nextBaseCents)}${unit}.`;
    }
    if (!move.effectiveFrom) return 'From your next bill.';
    if (move.inTrial) {
        return `From ${shortDate(move.effectiveFrom)}, when your ${trialLabel(sub.promoCode)} ends.`;
    }
    return `From your next bill on ${shortDate(move.effectiveFrom)}. Until then you pay ${dollars(
        move.nextBaseCents
    )}${unit}.`;
}

// POST /api/subscription/move-preview  { userId, homeAddress }
//
// What moving the fixed address would cost, before the customer saves it.
exports.movePreview = async (req, res) => {
    const { userId, homeAddress } = req.body || {};
    try {
        const homeError = validateAddress(homeAddress, 'homeAddress');
        if (homeError) return res.status(400).json({ success: false, message: homeError });
        const sub = await Subscription.findOne({
            user: userId,
            status: { $in: ['active', 'past_due'] },
        });
        if (!sub) {
            return res.status(404).json({ success: false, message: 'No subscription found' });
        }
        const locked = isLocked(sub);
        // Only Permanent valet is priced by its address. Any other plan keeps
        // its price wherever the address goes.
        if (sub.tier !== 'home_garage') {
            return res.status(200).json({
                success: true,
                available: true,
                area: null,
                priceChanges: false,
                currentAmountCents: sub.amountCents,
                nextAmountCents: sub.pendingAmountCents ?? sub.amountCents,
                effectiveFrom: null,
                locked,
                note: `Your price stays ${dollars(sub.amountCents)}${perUnit(sub.interval)}.`,
            });
        }
        const table = await getTable();
        const move = movePricing(table, sub, homeAddress);
        if (!move.offered) {
            return res.status(200).json({
                success: true,
                available: false,
                message: NOT_OFFERED_MESSAGE,
                area: null,
                priceChanges: false,
                currentAmountCents: sub.amountCents,
                nextAmountCents: null,
                effectiveFrom: null,
                locked,
                note: NOT_OFFERED_MESSAGE,
            });
        }
        const shownCents = move.locked ? sub.amountCents : move.quote.amountCents;
        res.status(200).json({
            success: true,
            available: true,
            area: move.area,
            // "Permanent valet in SoHo · $775/mo", the card above the note.
            priceLine: {
                label: `${PLANS.home_garage.name} in ${move.area.label}`,
                amountCents: shownCents,
                amount: `${dollars(shownCents)}${perUnit(sub.interval)}`,
            },
            priceChanges: !move.locked && move.priceChanges,
            currentAmountCents: sub.amountCents,
            nextAmountCents: move.locked ? sub.amountCents : move.quote.amountCents,
            effectiveFrom: !move.locked && move.priceChanges ? move.effectiveFrom : null,
            locked: move.locked,
            note: moveNote(sub, move),
        });
    } catch (err) {
        console.error('movePreview error:', err);
        res.status(500).json({ success: false, message: 'Could not price that address', error: err.message });
    }
};

// PUT /api/subscription/schedule  { userId, aspSchedule?, homeAddress?, expectedAmountCents? }
//
// A Permanent valet subscription sold at neighborhood prices that moves its
// fixed address to a different price pays the new price from the next bill
// (Rishi, 2026-10-09): the Stripe item is swapped with no proration, so the
// period already paid for is untouched and the renewal bills the new amount.
// Inside a trial nothing was charged, so the new price applies at once. A
// subscription sold before is locked in: its address moves, its price does
// not.
exports.updateSchedule = async (req, res) => {
    const { userId, aspSchedule, homeAddress, expectedAmountCents } = req.body;
    try {
        const sub = await Subscription.findOne({
            user: userId,
            status: { $in: ['active', 'past_due'] },
        });
        if (!sub) {
            // The address editor and the cleaning days on a partner's plan
            // belong to the holder, like the rest of it.
            const holder = await partnersPlanHolder(userId);
            return res.status(404).json({
                success: false,
                message: holder ? onPartnersAccount(holder) : 'No subscription found',
            });
        }

        if (aspSchedule) {
            const scheduleError = validateAspSchedule(aspSchedule);
            if (scheduleError) {
                return res.status(400).json({ success: false, message: scheduleError });
            }
            const cap = sub.movesPerWeek || 2;
            if (aspSchedule.days.length > cap) {
                return res.status(400).json({
                    success: false,
                    message: `Your plan covers ${cap} move${cap === 1 ? '' : 's'} a week — pick at most that many days.`,
                });
            }
            // An edit that doesn't name a keys spot keeps the one the plan has.
            // Copied out as a plain object first: the live nested path is reset
            // by the assignment below, and Mongoose then reads it as undefined.
            const had = sub.aspSchedule && sub.aspSchedule.keysAt;
            const keysAt =
                aspSchedule.keysAt ||
                (had && had.lat != null && had.lng != null
                    ? { streetAddress: had.streetAddress, lat: had.lat, lng: had.lng }
                    : undefined);
            sub.aspSchedule = { ...aspSchedule, ...(keysAt ? { keysAt } : {}), source: 'edited' };
            // Same record, edited from the other end.
            await adoptFromSubscription(userId, sub.aspSchedule);
        }
        if (homeAddress) {
            const homeError = validateAddress(homeAddress, 'homeAddress');
            if (homeError) return res.status(400).json({ success: false, message: homeError });
            // The Fixed garage spot moves once every 30 days — that's the
            // deal. First set is free; each change starts the clock.
            const changed =
                sub.homeAddress?.streetAddress &&
                (sub.homeAddress.streetAddress !== homeAddress.streetAddress ||
                    sub.homeAddress.lat !== homeAddress.lat);
            if (changed) {
                const lockUntil = sub.homeAddressChangedAt
                    ? sub.homeAddressChangedAt.getTime() + 30 * 24 * 60 * 60 * 1000
                    : 0;
                if (Date.now() < lockUntil) {
                    const days = Math.ceil((lockUntil - Date.now()) / (24 * 60 * 60 * 1000));
                    return res.status(400).json({
                        success: false,
                        message: `Your fixed spot can change once a month — next change in ${days} day${days === 1 ? '' : 's'}.`,
                    });
                }
                sub.homeAddressChangedAt = new Date();
            }

            if (sub.tier === 'home_garage') {
                const table = await getTable();
                const move = movePricing(table, sub, homeAddress);
                if (!move.offered) {
                    return res
                        .status(400)
                        .json({ success: false, code: 'NOT_OFFERED', message: NOT_OFFERED_MESSAGE });
                }
                if (!move.locked && move.priceChanges) {
                    // Money moves on this one, so the client must show the new
                    // price first. One that cannot (a shipped build) is told
                    // to update rather than have the price changed under it.
                    const priceGuard = checkExpectedAmount(table, move.quote, expectedAmountCents, {
                        action: 'move your fixed address',
                        requireExpected: true,
                    });
                    if (priceGuard) return res.status(priceGuard.status).json(priceGuard.body);
                    if (!stripe()) {
                        return res.status(503).json({ success: false, message: 'Payment service unavailable' });
                    }
                    const priceId = await resolveStripePrice(move.quote);
                    if (sub.stripeSubscriptionId) {
                        const stripeSub = await stripe().subscriptions.retrieve(sub.stripeSubscriptionId);
                        const itemId = planItemOf(stripeSub).id;
                        await stripe().subscriptions.update(sub.stripeSubscriptionId, {
                            items: [{ id: itemId, price: priceId, quantity: 1 }],
                            proration_behavior: 'none',
                        });
                    }
                    sub.stripePriceId = priceId;
                    if (move.inTrial || move.quote.amountCents === sub.amountCents) {
                        // Inside a trial, or moving back to the price they pay
                        // today: nothing waits for the next bill.
                        sub.amountCents = move.quote.amountCents;
                        sub.pendingAmountCents = undefined;
                        sub.pendingAmountFrom = undefined;
                    } else {
                        sub.pendingAmountCents = move.quote.amountCents;
                        sub.pendingAmountFrom = sub.currentPeriodEnd || new Date();
                    }
                }
                if (!move.locked) {
                    sub.pricing = pricingSnapshot(move.quote);
                }
                req.moveNote = moveNote(sub, move);
            }
            sub.homeAddress = homeAddress;
        }
        await sub.save();

        res.status(200).json({
            success: true,
            ...(req.moveNote ? { message: req.moveNote } : {}),
            subscription: await buildStatusPayload(sub),
        });
    } catch (err) {
        console.error('updateSchedule error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to update schedule',
            error: err.message,
        });
    }
};

// GET /api/subscription/prefill/:userId
// Seed the onboarding form so the subscription wizard's days step arrives
// pre-answered.
//
// The customer's own cleaning schedule is the answer whenever it exists —
// they set it on the home screen and it is the same record the scheduler
// books against, so the wizard should be confirming it rather than asking
// again. Guessing from an old booking is now only the fallback for someone
// who has never set one.
exports.getPrefill = async (req, res) => {
    const { userId } = req.params;
    try {
        // The wizard this seeds only ends in a purchase, and a linked partner
        // covered by the other one's plan cannot make one (createSubscription
        // answers ON_PARTNERS_PLAN). Say so here, before they fill it in.
        if (mongoose.isValidObjectId(userId)) {
            const holder = await partnersPlanHolder(userId);
            if (holder) {
                return res.status(404).json({ success: false, message: onPartnersAccount(holder) });
            }
        }

        const owner = await User.findById(userId).select('cleaningSchedule').lean();
        const cs = owner && owner.cleaningSchedule;
        if (cs && (cs.days || []).length && cs.address) {
            return res.status(200).json({
                success: true,
                prefill: {
                    address: cs.address,
                    // `day` kept for the existing app build, which reads a
                    // single day; `days` is the full schedule.
                    day: cs.days[0],
                    days: cs.days,
                    reminderLeadMin: cs.reminderLeadMin ?? 60,
                    source: 'cleaning_schedule',
                },
            });
        }

        const lastAsp = await Order.findOne({
            customer: userId,
            aspMode: true,
            orderType: 'parking',
            autoBookKey: { $exists: false }, // manual bookings only
            // A move that went ahead, not one cancelled or never paid (Nov 5 2026).
            status: { $ne: 'cancelled' },
            $or: [{ paymentStatus: 'paid' }, { isFreeService: true }, { coveredBySubscription: { $ne: null } }],
        }).sort({ createdAt: -1 });

        if (!lastAsp) {
            return res.status(200).json({ success: true, prefill: null });
        }

        const c = nyClock(new Date(lastAsp.pickUpTime));
        res.status(200).json({
            success: true,
            prefill: {
                address: lastAsp.customerLocation,
                day: { weekday: c.weekday, hour: c.hour, minute: c.minute },
                source: 'first_booking',
            },
        });
    } catch (err) {
        console.error('getPrefill error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to load prefill',
            error: err.message,
        });
    }
};

// ---------------------------------------------------------------------------
// Webhook appliers — called from paymentController.handleStripeWebhook with
// an already-verified event. Idempotent: replaying an event converges on the
// same state.
// ---------------------------------------------------------------------------

async function activateLocal(sub, invoice, stripeSub) {
    // Terminal docs stay terminal — Stripe retries deliveries for days and
    // guarantees no ordering, so a late invoice.paid must never resurrect a
    // subscription that customer.subscription.deleted already closed.
    if (sub.status === 'cancelled') {
        console.log(`Subscription ${sub._id} is cancelled — ignoring late activation`);
        return;
    }
    sub.status = 'active';
    if (!sub.activatedAt) sub.activatedAt = new Date();
    if (stripeSub) {
        // Mirror the trial window so cancel copy and refund math know that
        // nothing has been charged yet.
        sub.trialEndsAt = stripeSub.trial_end ? new Date(stripeSub.trial_end * 1000) : undefined;
        if (stripeSub.current_period_start) {
            sub.currentPeriodStart = new Date(stripeSub.current_period_start * 1000);
        }
        if (stripeSub.current_period_end) {
            sub.currentPeriodEnd = new Date(stripeSub.current_period_end * 1000);
        }
        sub.cancelAtPeriodEnd = !!stripeSub.cancel_at_period_end;
    }
    if (invoice && invoice.id && !(sub.payments || []).some((p) => p.invoiceId === invoice.id)) {
        sub.payments.push({
            invoiceId: invoice.id,
            amountCents: invoice.amount_paid || 0,
            paidAt: new Date(),
        });
    }
    try {
        await sub.save();
    } catch (err) {
        if (err && err.code === 11000) {
            // The partial unique index says this user already has a live
            // subscription — a concurrent purchase won the race. Void this
            // one on Stripe so nobody is double-billed, and shout: the
            // already-paid first invoice needs a manual refund.
            console.error(
                `CRITICAL: duplicate active subscription for user ${sub.user} — ` +
                    `voiding stripe sub ${sub.stripeSubscriptionId}; refund its paid invoice manually`
            );
            sub.status = 'cancelled';
            sub.cancelledAt = new Date();
            await sub.save();
            if (stripe() && sub.stripeSubscriptionId) {
                try {
                    await stripe().subscriptions.cancel(sub.stripeSubscriptionId);
                } catch (cancelErr) {
                    console.error('Failed to void duplicate stripe sub:', cancelErr.message);
                }
            }
            return;
        }
        throw err;
    }
    await User.findByIdAndUpdate(sub.user, {
        $set: { activeSubscription: sub._id },
        // The plan started, so a campaign code parked on the account has done
        // its job. Leaving it would quietly discount the NEXT plan.
        $unset: { pendingPromoCode: 1, pendingPromoSetAt: 1 },
    });
    // Bookkeeping that must never undo an activation: an admin code's
    // redemption count.
    try {
        await countRedemption(sub);
    } catch (err) {
        console.error(`activateLocal: could not count the code on ${sub._id}:`, err.message);
    }
    // The unlock tree counts this subscriber in their neighborhood.
    try {
        await unlocks.recordActiveSubscription(sub);
    } catch (err) {
        console.error(`activateLocal: could not record ${sub._id} in its neighborhood:`, err.message);
    }
    console.log(`Subscription ${sub._id} active (tier ${sub.tier}, user ${sub.user})`);
}

// A fixed-address move left a new price waiting for the next bill
// (updateSchedule). Stripe's item already carries it, so the renewal invoice
// is billed at it; this is where the local mirror catches up.
function applyPendingAmount(sub, invoice, now = new Date()) {
    if (sub.pendingAmountCents === undefined || sub.pendingAmountCents === null) return false;
    if (!invoice || invoice.billing_reason !== 'subscription_cycle') return false;
    // A day of slack for a renewal that lands a little before the period end.
    const from = sub.pendingAmountFrom ? sub.pendingAmountFrom.getTime() : 0;
    if (now.getTime() < from - 24 * 60 * 60 * 1000) return false;
    sub.amountCents = sub.pendingAmountCents;
    sub.pendingAmountCents = undefined;
    sub.pendingAmountFrom = undefined;
    return true;
}

function subscriptionIdFromInvoice(invoice) {
    if (invoice.subscription) {
        return typeof invoice.subscription === 'string'
            ? invoice.subscription
            : invoice.subscription.id;
    }
    // basil/clover payload shape (2025-03-31+): the link moved to
    // invoice.parent. Our endpoint is pinned to acacia, but a re-created or
    // dashboard-made endpoint would default to the account version — read
    // both so a version drift degrades to nothing worse than an extra fetch.
    const parentSub =
        invoice.parent &&
        invoice.parent.subscription_details &&
        invoice.parent.subscription_details.subscription;
    if (parentSub) return typeof parentSub === 'string' ? parentSub : parentSub.id;
    const line = invoice.lines && invoice.lines.data && invoice.lines.data[0];
    if (line && line.subscription) return line.subscription;
    return null;
}

// invoice.paid — first invoice activates; renewals extend the period and
// record the payment for the value indicator.
async function applyInvoicePaid(invoice) {
    let stripeSubId = subscriptionIdFromInvoice(invoice);
    if (!stripeSubId && stripe() && invoice.id) {
        // Unrecognized payload shape — re-fetch through the pinned SDK,
        // whose response shape we control.
        try {
            const fresh = await stripe().invoices.retrieve(invoice.id);
            stripeSubId = subscriptionIdFromInvoice(fresh);
        } catch (err) {
            console.error('invoice.paid: invoice refetch failed', invoice.id, err.message);
        }
    }
    if (!stripeSubId) return { handled: false, reason: 'not_a_subscription_invoice' };

    const sub = await Subscription.findOne({ stripeSubscriptionId: stripeSubId });
    if (!sub) return { handled: false, reason: 'unknown_subscription' };
    if (sub.status === 'cancelled') {
        return { handled: true, subscriptionId: sub._id, ignored: 'terminal' };
    }

    let stripeSub = null;
    if (stripe()) {
        try {
            stripeSub = await stripe().subscriptions.retrieve(stripeSubId);
        } catch (err) {
            console.error('invoice.paid: could not retrieve subscription', stripeSubId, err.message);
        }
    }
    // The retrieve reflects CURRENT state — if Stripe already considers this
    // subscription dead, mirror that instead of activating off a stale event.
    if (stripeSub && ['canceled', 'incomplete_expired'].includes(stripeSub.status)) {
        return applySubscriptionUpdated(stripeSub, true);
    }
    // A free month opens with a $0 invoice that Stripe marks paid on the
    // spot. That invoice is not a customer agreeing to anything: until a card
    // is behind the plan, an abandoned payment sheet would otherwise buy a
    // month of valet service with one tap and no way to charge for month two.
    if (sub.status === 'incomplete' && stripeSub && stripeSub.status === 'trialing') {
        const ready = await ensureTrialPaymentMethod(stripeSub, { sub });
        if (!ready) {
            return { handled: true, subscriptionId: sub._id, ignored: 'trial_awaiting_card' };
        }
    }
    applyPendingAmount(sub, invoice);
    await activateLocal(sub, invoice, stripeSub);
    return { handled: true, subscriptionId: sub._id };
}

// invoice.payment_failed — entitlements pause; Stripe keeps retrying the
// card and either a later invoice.paid re-activates or the subscription is
// cancelled by Stripe's dunning settings (customer.subscription.deleted).
async function applyInvoicePaymentFailed(invoice) {
    const stripeSubId = subscriptionIdFromInvoice(invoice);
    if (!stripeSubId) return { handled: false, reason: 'not_a_subscription_invoice' };

    const sub = await Subscription.findOne({ stripeSubscriptionId: stripeSubId });
    if (!sub) return { handled: false, reason: 'unknown_subscription' };
    if (sub.status === 'incomplete' || sub.status === 'cancelled') {
        // First payment never went through (a retry purchase voids the doc)
        // or the sub is already terminal — nothing to pause.
        return { handled: true, subscriptionId: sub._id };
    }

    // Deliveries are unordered and retried for days — check what Stripe
    // thinks NOW before pausing entitlements off a possibly-stale failure.
    if (stripe()) {
        try {
            const fresh = await stripe().subscriptions.retrieve(stripeSubId);
            if (['active', 'trialing'].includes(fresh.status)) {
                return { handled: true, subscriptionId: sub._id, ignored: 'stale_event' };
            }
        } catch (err) {
            console.error('payment_failed: subscription refetch failed', stripeSubId, err.message);
        }
    }

    sub.status = 'past_due';
    await sub.save();
    console.log(`Subscription ${sub._id} past_due (invoice ${invoice.id})`);
    return { handled: true, subscriptionId: sub._id };
}

const STRIPE_STATUS_MAP = {
    active: 'active',
    trialing: 'active',
    past_due: 'past_due',
    unpaid: 'past_due',
    canceled: 'cancelled',
    incomplete: 'incomplete',
    incomplete_expired: 'cancelled',
};

// customer.subscription.updated / .deleted — keep the mirror honest.
async function applySubscriptionUpdated(stripeSub, isDeletion = false) {
    const sub = await Subscription.findOne({ stripeSubscriptionId: stripeSub.id });
    if (!sub) return { handled: false, reason: 'unknown_subscription' };

    // For live updates, mirror Stripe's CURRENT state rather than the event
    // payload — deliveries are unordered, and a refetch through the pinned
    // SDK also normalizes payload-shape differences across API versions.
    if (!isDeletion && stripe()) {
        try {
            stripeSub = await stripe().subscriptions.retrieve(stripeSub.id);
        } catch (err) {
            console.error('subscription.updated: refetch failed', stripeSub.id, err.message);
        }
    }

    // Same rule as invoice.paid: a trial that has never had a card behind it
    // stays incomplete, however Stripe describes it.
    if (!isDeletion && sub.status === 'incomplete' && stripeSub.status === 'trialing') {
        const ready = await ensureTrialPaymentMethod(stripeSub, { sub });
        if (!ready) {
            return { handled: true, subscriptionId: sub._id, ignored: 'trial_awaiting_card' };
        }
    }

    const mapped = isDeletion ? 'cancelled' : STRIPE_STATUS_MAP[stripeSub.status] || sub.status;

    // Never resurrect a terminal doc, and don't let an out-of-order 'updated'
    // event downgrade an activation that invoice.paid already applied.
    if (sub.status === 'cancelled' && mapped !== 'cancelled') {
        return { handled: true, subscriptionId: sub._id, ignored: 'terminal' };
    }

    sub.status = mapped;
    // Stamp the start. Without this, a plan that went live through this path
    // (rather than activateLocal) never counts as "started" — and a trial
    // cancelled mid-month could redeem its first-time-only code again.
    if (mapped === 'active' && !sub.activatedAt) sub.activatedAt = new Date();
    if (stripeSub.current_period_start) {
        sub.currentPeriodStart = new Date(stripeSub.current_period_start * 1000);
    }
    if (stripeSub.current_period_end) {
        sub.currentPeriodEnd = new Date(stripeSub.current_period_end * 1000);
    }
    sub.cancelAtPeriodEnd = !!stripeSub.cancel_at_period_end;
    if (mapped === 'cancelled' && !sub.cancelledAt) sub.cancelledAt = new Date();
    await sub.save();

    if (mapped === 'cancelled') {
        await User.findOneAndUpdate(
            { _id: sub.user, activeSubscription: sub._id },
            { $unset: { activeSubscription: 1 } }
        );
        try {
            await unlocks.subscriptionEnded(sub);
        } catch (err) {
            console.error(`applySubscriptionUpdated: could not end ${sub._id}'s membership:`, err.message);
        }
    } else if (mapped === 'active') {
        await User.findByIdAndUpdate(sub.user, {
            $set: { activeSubscription: sub._id },
            // The plan started, so a campaign code parked on the account has
            // done its job. Leaving it would quietly discount the NEXT plan.
            $unset: { pendingPromoCode: 1, pendingPromoSetAt: 1 },
        });
    }

    console.log(`Subscription ${sub._id} → ${mapped} (stripe ${stripeSub.status})`);
    return { handled: true, subscriptionId: sub._id };
}

// payment_intent.succeeded for a free month's dollar card check. The app's
// status poll does the same work, but a customer who closes the app the
// second the sheet clears should still come back to a running plan.
exports.applyTrialCardCheckPaid = async (paymentIntent) => {
    const subId = paymentIntent.metadata && paymentIntent.metadata.subscriptionId;
    if (!subId) return { handled: false, reason: 'no_subscription_id' };
    const sub = await Subscription.findById(subId);
    if (!sub) return { handled: false, reason: 'unknown_subscription' };
    if (sub.status === 'cancelled') return { handled: true, ignored: 'terminal' };
    if (!stripe() || !sub.stripeSubscriptionId) return { handled: false, reason: 'no_stripe' };
    try {
        const stripeSub = await stripe().subscriptions.retrieve(sub.stripeSubscriptionId, {
            expand: ['pending_setup_intent'],
        });
        if (!['trialing', 'active'].includes(stripeSub.status)) {
            return { handled: false, reason: `stripe_status_${stripeSub.status}` };
        }
        const ready = await ensureTrialPaymentMethod(stripeSub, { sub });
        if (!ready) return { handled: false, reason: 'no_payment_method' };
        await activateLocal(sub, null, stripeSub);
        await refundTrialDeposit(sub);
        return { handled: true, subscriptionId: sub._id };
    } catch (err) {
        console.error('applyTrialCardCheckPaid error:', err.message);
        return { handled: false, reason: err.message };
    }
};

// Entry point for paymentController's webhook switch.
async function applyStripeSubscriptionEvent(event) {
    const obj = event.data && event.data.object;
    if (!obj) return { handled: false, reason: 'no_object' };
    switch (event.type) {
        case 'invoice.paid':
            return applyInvoicePaid(obj);
        case 'invoice.payment_failed':
            return applyInvoicePaymentFailed(obj);
        case 'customer.subscription.updated':
            return applySubscriptionUpdated(obj, false);
        case 'customer.subscription.deleted':
            return applySubscriptionUpdated(obj, true);
        default:
            return { handled: false, reason: 'unhandled_type' };
    }
}

exports.applyStripeSubscriptionEvent = applyStripeSubscriptionEvent;
exports.activateLocal = activateLocal;
exports.ensureStripeCustomer = ensureStripeCustomer;
exports.applyPendingAmount = applyPendingAmount;
exports.applyInvoicePaid = applyInvoicePaid;
exports.applyInvoicePaymentFailed = applyInvoicePaymentFailed;
exports.applySubscriptionUpdated = applySubscriptionUpdated;
exports.SUBSCRIPTION_EVENT_TYPES = [
    'invoice.paid',
    'invoice.payment_failed',
    'customer.subscription.updated',
    'customer.subscription.deleted',
];
