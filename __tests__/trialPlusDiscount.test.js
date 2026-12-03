/**
 * A free trial that also lowers the bills after it (Dec 3 2026, Rishi for
 * Jeana Marinelli: the first week free, then $250/mo for 2 months, then the
 * plan's $300/mo).
 *
 * Run: npx jest trialPlusDiscount
 *
 *   - the waitlist page and the plan status say "$250/mo for 2 months, then $300/mo"
 *   - on the start day Stripe gets both the 7 free days and a $50-off coupon
 *     for 2 months
 *   - a plain free-trial code (FREEWEEK) reads and charges exactly as before
 */
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
jest.mock('../services/operatorAlert', () => ({ raise: jest.fn(async () => ({})), SEVERITY: { WARN: 'warn' } }));
jest.mock('../services/realtime', () => ({ set: jest.fn(), toUser: jest.fn() }));
jest.mock('firebase-admin', () => ({
    messaging: () => ({ send: async () => 'x', sendEachForMulticast: async () => ({ responses: [] }) }),
    auth: () => ({ verifyIdToken: async () => ({ uid: 'x' }) }),
}));

const stripeClient = require('../services/stripeClient');
const User = require('../models/User');
const UnlockMember = require('../models/UnlockMember');
const PromoCode = require('../models/PromoCode');
const unlocks = require('../services/neighborhoodUnlocks');
const promos = require('../services/subscriptionPromos');

const CHELSEA = 'manhattan-chelsea';
let created;
let coupons;
let mongo;

function stubStripe() {
    created = [];
    coupons = [];
    stripeClient.set({
        prices: {
            list: async ({ lookup_keys: keys }) =>
                keys && keys[0] === 'vn_home_garage_monthly'
                    ? { data: [{ id: 'price_anchor', active: true, product: 'prod_garage' }] }
                    : { data: [] },
            search: async () => ({ data: [] }),
            create: async (p) => ({ id: `price_${p.unit_amount}`, ...p }),
        },
        coupons: {
            create: async (params) => {
                coupons.push(params);
                return { id: `coupon_${coupons.length}`, ...params };
            },
            retrieve: async () => ({ id: 'x' }),
        },
        subscriptions: {
            create: async (params, opts) => {
                created.push({ params, opts });
                return {
                    id: `sub_${created.length}`,
                    status: 'trialing',
                    trial_end: 1999999999,
                    current_period_start: 1,
                    current_period_end: 2,
                    latest_invoice: { id: `in_${created.length}`, amount_paid: 0, status: 'paid' },
                };
            },
        },
        paymentMethods: { retrieve: async () => ({ card: { brand: 'amex', last4: '5003' } }) },
        customers: { update: async () => ({}) },
    });
}

beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
    stripeClient.reset();
    await mongoose.disconnect();
    await mongo.stop();
});
beforeEach(async () => {
    await mongoose.connection.db.dropDatabase();
    stubStripe();
    await PromoCode.create({
        code: 'JEANATEST',
        kind: 'free_trial',
        trialDays: 7,
        amountOffCents: 5000,
        duration: 'repeating',
        durationInMonths: 2,
        appliesTo: { tier: 'home_garage', interval: 'month' },
        maxRedemptions: 1,
        active: true,
    });
    // As it is in production (an admin-made code since Oct 23 2026).
    await PromoCode.create({
        code: 'FREEWEEK',
        kind: 'free_trial',
        trialDays: 7,
        appliesTo: { tier: 'home_garage', interval: 'month' },
        firstTimeOnly: true,
        headline: 'First week free',
        active: true,
    });
});

async function member(i, promoCode, status = 'pending_card') {
    const user = await User.create({ verified: true, phone: `+1917555${String(2000 + i)}` });
    return UnlockMember.create({
        neighborhood: CHELSEA,
        borough: 'Manhattan',
        neighborhoodName: 'Chelsea',
        source: 'self',
        status,
        user: user._id,
        liveUser: user._id,
        plan: { tier: 'home_garage', interval: 'month', amountCents: 30000, commissionCents: 5000, ...(promoCode ? { promoCode } : {}) },
        homeAddress: { streetAddress: `${300 + i} W 20th St`, lat: 40.7425, lng: -73.997 },
        stripeCustomerId: `cus_${i}`,
    });
}

test('the code is both a free trial and a discount', async () => {
    const promo = await promos.findPromo('JEANATEST');
    expect(promo.kind).toBe('free_trial');
    expect(promos.trialWithDiscount(promo)).toBe(true);
    expect(promos.isDiscount(promo)).toBe(true);
    expect(promos.discountedCents(promo, 30000)).toBe(25000);
    expect(promos.discountRefusal(promo, 30000)).toBeNull();

    const plain = await promos.findPromo('FREEWEEK');
    expect(plain.kind).toBe('free_trial');
    expect(promos.trialWithDiscount(plain)).toBe(false);
    expect(promos.isDiscount(plain)).toBe(false);
});

test('her waitlist page and plan status say $250/mo for 2 months, then $300/mo', async () => {
    const m = await member(1, 'JEANATEST', 'waiting');
    const view = await unlocks.memberView(m);
    expect(view.price.label).toBe('$250/mo for 2 months, then $300/mo · Permanent valet in Chelsea');
    expect(view.copy.priceLine).toBe(view.price.label);
    expect(view.price.freeDays).toBe(7);
    expect(view.price.firstChargeCents).toBe(0);
    expect(view.price.introCents).toBe(25000);
    expect(view.price.introMonths).toBe(2);
    expect(view.after.fine).toBe('Nothing is charged until the start date.');

    // Once a start date is set, the start-day sentence names both prices.
    m.status = 'scheduled';
    m.startsAt = new Date('2026-12-21T13:00:00Z');
    m.cardBrand = 'amex';
    m.cardLast4 = '5003';
    const scheduled = await unlocks.memberView(m);
    expect(scheduled.after.body).toMatch(/The first 7 days are free, then \$250\/mo for 2 months, then \$300\/mo on your /);
});

test('FREEWEEK alone reads exactly as before', async () => {
    const view = await unlocks.memberView(await member(2, 'FREEWEEK', 'waiting'));
    expect(view.price.label).toBe('$300/mo · Permanent valet in Chelsea');
    expect(view.price.freeDays).toBe(7);
    expect(view.price.introCents).toBeNull();
    expect(view.price.introMonths).toBeNull();
});

test('on the start day Stripe gets the 7 free days and a $50-off coupon for 2 months', async () => {
    const unlockAt = new Date('2026-10-09T18:00:00Z');
    for (let i = 0; i < 9; i++) await unlocks.markCardSaved(await member(10 + i, i === 0 ? 'FREEWEEK' : null), `pm_${i}`, unlockAt);
    await unlocks.markCardSaved(await member(30, 'JEANATEST'), 'pm_jeana', unlockAt);
    await unlocks.tick({ now: new Date('2026-10-12T12:00:30Z') });

    expect(created).toHaveLength(10);
    const jeana = created.find((c) => c.params.metadata.promoCode === 'JEANATEST');
    expect(jeana.params.trial_period_days).toBe(7);
    expect(jeana.params.discounts).toEqual([{ coupon: 'coupon_1' }]);
    expect(coupons).toHaveLength(1);
    expect(coupons[0]).toMatchObject({ amount_off: 5000, currency: 'usd', duration: 'repeating', duration_in_months: 2 });

    // FREEWEEK still gets only its trial, and no coupon.
    const freeweek = created.find((c) => c.params.metadata.promoCode === 'FREEWEEK');
    expect(freeweek.params.trial_period_days).toBe(7);
    expect(freeweek.params.discounts).toBeUndefined();
});
