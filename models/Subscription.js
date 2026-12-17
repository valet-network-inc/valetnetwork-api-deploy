const mongoose = require('mongoose');

// Subscriptions v2 (2026-08-14): Stripe Billing recurring plans.
//
// Three tiers, weekly or monthly. The Stripe subscription object is the
// billing source of truth; this doc mirrors the state we act on (webhooks
// keep it in sync) plus the service-side config Stripe knows nothing about:
// the customer's street-cleaning schedule and home address.
//
// The pre-v2 doorman-referral schema (subscriptionType Standard/Garage,
// nextBillingDate, commission fields) is retired. Old docs — there is one
// seeded test doc in prod — have no `status` field and therefore never match
// v2 queries, which always filter on status.
const SubscriptionSchema = new mongoose.Schema(
    {
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        tier: {
            type: String,
            enum: ['street_cleaning', 'home_garage', 'valet_anywhere'],
            required: true,
        },
        interval: {
            type: String,
            enum: ['week', 'month'],
            required: true,
        },
        // Mirrors the Stripe subscription lifecycle. Entitlements exist only
        // while 'active'; 'past_due' pauses them (Stripe keeps retrying the
        // card); 'cancelled' is terminal.
        status: {
            type: String,
            enum: ['incomplete', 'active', 'past_due', 'cancelled'],
            default: 'incomplete',
        },
        amountCents: {
            type: Number,
            required: true,
        },
        // More than one car on the plan (Nov 4 2026, Rishi: "if an account is on
        // a plan, and another account is added to the plan, an additional car on
        // the plan is another $150/mo"; Dec 17 2026: on the Upper West Side, half
        // the plan's own price, so $150 on $300 and $250 on $500). The plan covers
        // 1 + extraCars cars at a
        // time; they bill as one more Stripe item (metadata vn: 'extra_car', its
        // id in extraCarStripeItemId) at extraCarAmountCents each.
        extraCars: {
            type: Number,
            min: 0,
            max: 2,
            default: 0,
        },
        extraCarAmountCents: {
            type: Number,
        },
        extraCarStripeItemId: {
            type: String,
        },
        // street_cleaning only: how many covered moves per week was bought
        // (Stripe quantity). Also caps the weekly covered-move count.
        movesPerWeek: {
            type: Number,
            min: 1,
            max: 2,
            default: 2,
        },
        stripeCustomerId: {
            type: String,
        },
        stripeSubscriptionId: {
            type: String,
            unique: true,
            sparse: true,
        },
        stripePriceId: {
            type: String,
        },
        currentPeriodStart: {
            type: Date,
        },
        currentPeriodEnd: {
            type: Date,
        },
        cancelAtPeriodEnd: {
            type: Boolean,
            default: false,
        },
        cancelledAt: {
            type: Date,
        },
        // Promo code redeemed at purchase (HANDSFREE etc.). Kept on the doc
        // so a trial code can be limited to one per customer and so the
        // dashboard can count redemptions.
        promoCode: {
            type: String,
        },
        // End of a free trial period. While now < trialEndsAt the plan is
        // fully entitled and nothing has been charged — the cancel refund
        // and the app's copy both read this.
        trialEndsAt: {
            type: Date,
        },
        // Older app builds can only open a payment sheet, never a card-save
        // sheet, so a free month verifies the card with a $1 charge that is
        // refunded the moment the plan starts. These two track it.
        trialDepositPaymentIntentId: {
            type: String,
        },
        trialDepositRefundedAt: {
            type: Date,
        },
        // First time this plan went live. The marker for "this customer has
        // had a plan before", which a first-plan-only promo checks.
        activatedAt: {
            type: Date,
        },
        // Street-cleaning schedule driving the auto-ASP scheduler. Times are
        // the sweep start in America/New_York local clock time.
        aspSchedule: {
            address: {
                streetAddress: { type: String },
                lat: { type: Number },
                lng: { type: Number },
            },
            days: [
                {
                    _id: false,
                    weekday: { type: Number, min: 0, max: 6 }, // 0 = Sunday (JS convention)
                    hour: { type: Number, min: 0, max: 23 },
                    minute: { type: Number, min: 0, max: 59 },
                },
            ],
            source: {
                type: String,
                enum: ['onboarding', 'first_booking', 'edited'],
                default: 'onboarding',
            },
            // Where the valet gets the keys before every move (Nov 11 2026, the
            // plan signup's "Where should we get the keys?"). Unset = at the car.
            keysAt: {
                streetAddress: { type: String },
                lat: { type: Number },
                lng: { type: Number },
            },
        },
        // The FIXED SPOT where the free daily park+retrieval applies for the
        // Fixed garage tier. Changeable once every 30 days.
        homeAddress: {
            streetAddress: { type: String },
            lat: { type: Number },
            lng: { type: Number },
        },
        homeAddressChangedAt: {
            type: Date,
        },
        // Neighborhood pricing (2026-10-09). Set on every subscription sold at
        // the new prices: a purchase, a waitlist start, a change into another
        // tier. A doc WITHOUT it was sold before and is locked in — its price
        // never changes, not on an address move and not on an interval change
        // (services/planPricing.js isLocked).
        pricing: {
            model: { type: String }, // 'neighborhood_v1'
            borough: { type: String },
            neighborhood: { type: String },
            // neighborhoodPricing.neighborhoodKey: the unlock row it belongs to.
            neighborhoodKey: { type: String },
            // What the customer sees: the neighborhood ("Chelsea", "Park Slope").
            label: { type: String },
            // The table's price at sale (or at the last address move).
            listAmountCents: { type: Number },
            // The table's monthly commission for that row, same moment.
            commissionCents: { type: Number },
            pricedAt: { type: Date },
        },
        // A new-price subscription that moved its fixed address to a
        // different price pays the new one from the next bill. Stripe's item
        // already carries the new price; amountCents follows when the renewal
        // lands (subscriptionController applyPendingAmount).
        pendingAmountCents: {
            type: Number,
        },
        pendingAmountFrom: {
            type: Date,
        },
        // The rep this subscription is credited to: it came through their
        // invite, or the customer typed a code that carries them.
        rep: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Rep',
        },
        // The neighborhood's monthly commission at the moment of sale. Rep
        // earnings read this, never the live table, so a later price edit
        // does not change what a rep was promised.
        repCommissionCents: {
            type: Number,
        },
        // The neighborhood membership this plan came out of
        // (models/UnlockMember.js): a waitlist start, an invite, or a
        // subscriber who joined an unlocked neighborhood.
        unlockMember: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'UnlockMember',
        },
        // The customer whose referral code brought this subscriber in. They
        // earn $50 for each paid month, up to 12 (services/referrals.js).
        referredBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
        },
        referralCode: {
            type: String,
        },
        // Set the one time this subscription's code was counted against the
        // code's redemptions, so a replayed activation cannot count it twice.
        promoRedemptionCountedAt: {
            type: Date,
        },
        // Every settled Stripe invoice, for the value indicator's "what you
        // paid" side. Usage lives on Order.coveredBySubscription.
        payments: [
            {
                _id: false,
                invoiceId: { type: String },
                amountCents: { type: Number },
                paidAt: { type: Date },
            },
        ],
    },
    {
        timestamps: true,
    }
);

SubscriptionSchema.index({ user: 1, status: 1 });
SubscriptionSchema.index({ rep: 1 }, { sparse: true });
SubscriptionSchema.index({ referredBy: 1 }, { sparse: true });

// One live subscription per user, enforced by the database. Concurrent
// purchases both pass the app-level check; the second activation hits this
// index and activateLocal voids it on Stripe instead of double-billing.
SubscriptionSchema.index(
    { user: 1 },
    {
        unique: true,
        partialFilterExpression: { status: { $in: ['active', 'past_due'] } },
    }
);

module.exports = mongoose.model('Subscription', SubscriptionSchema);
