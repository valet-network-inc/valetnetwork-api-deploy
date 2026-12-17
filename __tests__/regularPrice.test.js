/**
 * The regular price past the Upper West Side's waitlist (Rishi, Dec 17 2026;
 * "do it only for the UWS for now"): its first 10 cards keep the waitlist's
 * price; after the 10th, a new Permanent valet plan there is $500 a month, and
 * a second car on an Upper West Side plan is half the plan's own price ($150
 * on $300, $250 on $500). Anywhere else nothing changes, even where a
 * neighborhood has unlocked.
 *
 * Run: npx jest regularPrice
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
const NeighborhoodUnlock = require('../models/NeighborhoodUnlock');
const Subscription = require('../models/Subscription');
const unlocks = require('../services/neighborhoodUnlocks');
const pricing = require('../services/neighborhoodPricing');
const { quotePlan } = require('../services/planPricing');
const { buildPriceQuote } = require('../services/priceQuote');
const { extraCarAmountCents } = require('../services/subscriptionService');
const waitlistController = require('../controllers/waitlistController');
const subscriptionController = require('../controllers/subscriptionController');
const accountLinkController = require('../controllers/accountLinkController');

const { getTable, weeklyFromMonthly } = pricing;
const UWS = 'manhattan-upper-west-side';
const CHELSEA = 'manhattan-chelsea';
// Public places, not anyone's home.
const UWS_HOME = { streetAddress: '200 Central Park West', lat: 40.7813, lng: -73.974 };
const UWS_MOVE = { streetAddress: '2245 Broadway', lat: 40.785, lng: -73.9794 };
const PARK_SLOPE = { streetAddress: '300 7th Ave', lat: 40.6712, lng: -73.9779 };
let mongo;

function stubStripe() {
    stripeClient.set({
        prices: {
            // The catalog's anchors (vn_home_garage_monthly, _weekly) exist; a
            // neighborhood price is minted from them.
            list: async ({ lookup_keys: keys }) =>
                keys && /^vn_[a-z_]+_(monthly|weekly)$/.test(keys[0])
                    ? { data: [{ id: `price_${keys[0]}`, active: true, product: 'prod_garage' }] }
                    : { data: [] },
            search: async () => ({ data: [] }),
            create: async (p) => ({ id: `price_${p.unit_amount}`, active: true, ...p }),
        },
        subscriptions: {
            create: async () => ({
                id: `sub_${Math.random().toString(36).slice(2)}`,
                status: 'active',
                current_period_start: 1,
                current_period_end: 2,
                latest_invoice: { id: 'in_1', amount_paid: 30000, status: 'paid' },
            }),
            retrieve: async (id) => ({ id, status: 'active', items: { data: [{ id: 'si_1' }] } }),
            update: async (id, args) => ({ id, status: 'active', ...args }),
        },
        paymentMethods: { retrieve: async () => ({ card: { brand: 'visa', last4: '4242' } }) },
        customers: { update: async () => ({}), retrieve: async (id) => ({ id, invoice_settings: {} }) },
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
    pricing.invalidate();
    stubStripe();
    // Like the live table: every neighborhood at $300 (the seed's Manhattan
    // rows still carry older prices).
    const table = await getTable();
    const manhattan = table.manhattan.map((r) => ({ ...r, monthlyCents: 30000, commissionCents: 5000 }));
    const saved = await pricing.saveTable({ manhattan }, 'test');
    if (saved.error) throw new Error(saved.error);
});

async function member(i, { neighborhood = UWS, status = 'pending_card', interval = 'month', amountCents = 30000 } = {}) {
    const user = await User.create({ verified: true, phone: `+1917555${String(2000 + i)}` });
    const uws = neighborhood === UWS;
    return UnlockMember.create({
        neighborhood,
        borough: 'Manhattan',
        neighborhoodName: uws ? 'Upper West Side' : 'Chelsea',
        source: 'self',
        status,
        user: user._id,
        liveUser: user._id,
        plan: { tier: 'home_garage', interval, amountCents, commissionCents: 5000 },
        homeAddress: uws
            ? { streetAddress: `${200 + i} W 86th St`, lat: 40.7878, lng: -73.9765 }
            : { streetAddress: `${200 + i} W 20th St`, lat: 40.7425, lng: -73.997 },
        stripeCustomerId: `cus_${i}`,
    });
}

function fakeRes() {
    const res = { code: 200, body: null };
    res.status = (c) => {
        res.code = c;
        return res;
    };
    res.json = (b) => {
        res.body = b;
        return res;
    };
    return res;
}

const quoteFor = (table, homeAddress, extra = {}) =>
    quotePlan(table, { tier: 'home_garage', interval: 'month', homeAddress, ...extra });

test('an Upper West Side quote is $300 until the 10th card, then the regular $500', async () => {
    const table = await getTable();
    const quote = quoteFor(table, UWS_HOME);
    expect(quote.error).toBeUndefined();
    expect(quote.area.key).toBe(UWS);
    expect(quote.amountCents).toBe(30000);
    expect(await unlocks.atRegularPrice(quote, table)).toBe(quote);

    await NeighborhoodUnlock.create({
        key: UWS,
        borough: 'Manhattan',
        name: 'Upper West Side',
        unlockedAt: new Date(),
        startsAt: new Date(Date.now() + 3 * 86400000),
    });
    expect(await unlocks.atRegularPrice(quote, table)).toMatchObject({
        amountCents: 50000,
        unitAmountCents: 50000,
        regular: true,
        waitlistAmountCents: 30000,
    });
    const weekly = quoteFor(table, UWS_HOME, { interval: 'week' });
    expect((await unlocks.atRegularPrice(weekly, table)).amountCents).toBe(weeklyFromMonthly(50000, table));
    // Never lowers a price; other plans pass through.
    const dearer = { ...quote, amountCents: 60000, unitAmountCents: 60000 };
    expect(await unlocks.atRegularPrice(dearer, table)).toBe(dearer);
    const street = quotePlan(table, { tier: 'street_cleaning', interval: 'month', movesPerWeek: 1, homeAddress: UWS_HOME });
    expect(await unlocks.atRegularPrice(street, table)).toBe(street);

    // The review card and its Subscribe button say $500.
    const { body } = await buildPriceQuote({
        tier: 'home_garage',
        interval: 'month',
        address: UWS_HOME,
        waitlistFor: unlocks.waitlistForQuote,
        adjustQuote: unlocks.atRegularPrice,
    });
    expect(body).toMatchObject({ amountCents: 50000, regular: true, waitlistAmountCents: 30000 });
    expect(body.cta).toContain('$500');

    // The share link's landing shows the price a new sign-up pays.
    const res = fakeRes();
    await waitlistController.neighborhood({ params: { key: UWS } }, res);
    expect(res.body.neighborhood).toMatchObject({ unlocked: true, monthlyCents: 50000 });
});

test('anywhere else an unlocked neighborhood keeps the table price, card step included', async () => {
    const table = await getTable();
    const quote = quoteFor(table, PARK_SLOPE);
    expect(quote.area.key).not.toBe(UWS);
    expect(quote.amountCents).toBe(30000);
    // Opened by hand, like Cobble Hill: still the table's price.
    await NeighborhoodUnlock.create({
        key: quote.area.key,
        borough: quote.area.borough,
        name: quote.area.label,
        unlockedAt: new Date(),
        startsAt: new Date(),
    });
    expect(await unlocks.atRegularPrice(quote, table)).toBe(quote);
    const { body } = await buildPriceQuote({
        tier: 'home_garage',
        interval: 'month',
        address: PARK_SLOPE,
        waitlistFor: unlocks.waitlistForQuote,
        adjustQuote: unlocks.atRegularPrice,
    });
    expect(body.amountCents).toBe(30000);
    expect(body.regular).toBeUndefined();
    const res = fakeRes();
    await waitlistController.neighborhood({ params: { key: quote.area.key } }, res);
    expect(res.body.neighborhood).toMatchObject({ unlocked: true, monthlyCents: 30000 });

    // Chelsea's 10th card leaves whoever is at the card step at their price.
    const early = await member(60, { neighborhood: CHELSEA });
    const at = new Date('2026-10-09T18:00:00Z');
    for (let i = 0; i < 10; i++) {
        await unlocks.markCardSaved(await member(70 + i, { neighborhood: CHELSEA }), `pm_c${i}`, at);
    }
    expect(await NeighborhoodUnlock.exists({ key: CHELSEA, unlockedAt: { $exists: true } })).toBeTruthy();
    expect((await UnlockMember.findById(early._id)).plan.amountCents).toBe(30000);
});

test('the 10th Upper West Side card moves whoever is still at the card step to $500; the first 10 keep $300', async () => {
    const at = new Date('2026-12-17T18:00:00Z');
    const early = await member(50);
    const earlyWeekly = await member(51, { interval: 'week', amountCents: 7500 });
    for (let i = 0; i < 10; i++) await unlocks.markCardSaved(await member(i), `pm_${i}`, at);
    expect(await UnlockMember.countDocuments({ status: 'scheduled', 'plan.amountCents': 30000 })).toBe(10);
    expect((await UnlockMember.findById(early._id)).plan.amountCents).toBe(50000);
    const table = await getTable();
    expect((await UnlockMember.findById(earlyWeekly._id)).plan.amountCents).toBe(weeklyFromMonthly(50000, table));

    // The card step shows the new price before a card is saved.
    const view = await unlocks.memberView(await UnlockMember.findById(early._id), at);
    expect(JSON.stringify(view)).toContain('$500');

    // Saved after the unlock: $500 from the start, and the ten at $300. The
    // Upper West Side starts Saturday, January 9, 8 AM ET.
    await unlocks.markCardSaved(await UnlockMember.findById(early._id), 'pm_50', new Date('2026-12-18T15:00:00Z'));
    await unlocks.tick({ now: new Date('2027-01-09T13:00:30Z') });
    const subs = await Subscription.find({ status: 'active' }).lean();
    expect(subs).toHaveLength(11);
    expect(subs.filter((s) => s.amountCents === 30000)).toHaveLength(10);
    const late = subs.find((s) => s.amountCents === 50000);
    expect(late.pricing).toMatchObject({ listAmountCents: 50000, neighborhoodKey: UWS });
    // A second car: $250 on the $500 plan, $150 on a $300 one.
    expect(await extraCarAmountCents(late)).toBe(25000);
    expect(await extraCarAmountCents(subs.find((s) => s.amountCents === 30000))).toBe(15000);
});

test('a second car is half the plan on the Upper West Side and $150 elsewhere; one already added keeps its price', async () => {
    const table = await getTable();
    const plan = (cents, neighborhoodKey, interval = 'month') => ({
        interval,
        amountCents: cents,
        pricing: { listAmountCents: cents, neighborhoodKey },
    });
    expect(await extraCarAmountCents(plan(30000, UWS))).toBe(15000);
    expect(await extraCarAmountCents(plan(50000, UWS))).toBe(25000);
    const weekly = weeklyFromMonthly(50000, table);
    expect(await extraCarAmountCents(plan(weekly, UWS, 'week'))).toBe(Math.round(weekly / 2));
    // Elsewhere, as before: $150 a month, or the weekly share of it.
    expect(await extraCarAmountCents({ interval: 'month', amountCents: 25000 })).toBe(15000);
    expect(await extraCarAmountCents(plan(30000, CHELSEA))).toBe(15000);
    expect(await extraCarAmountCents(plan(7500, CHELSEA, 'week'))).toBe(weeklyFromMonthly(15000, table));
    expect(await extraCarAmountCents({ ...plan(50000, UWS), extraCarAmountCents: 15000 })).toBe(15000);
});

/** A started Upper West Side Permanent valet plan, monthly, sold at `cents`. */
async function uwsPlan(cents, phone) {
    const user = await User.create({ verified: true, phone });
    await Subscription.create({
        user: user._id,
        tier: 'home_garage',
        interval: 'month',
        status: 'active',
        amountCents: cents,
        stripeCustomerId: `cus_${phone}`,
        stripeSubscriptionId: `sub_${phone}`,
        currentPeriodEnd: new Date(Date.now() + 20 * 86400000),
        homeAddress: UWS_HOME,
        pricing: { model: 'neighborhood_v1', neighborhoodKey: UWS, listAmountCents: cents, pricedAt: new Date() },
    });
    return user;
}

const unlockedNow = (key, name) =>
    NeighborhoodUnlock.create({ key, borough: 'Manhattan', name, unlockedAt: new Date(), startsAt: new Date() });

test("an Upper West Side $500 plan stays $500 when the car's home moves; a $300 one stays $300", async () => {
    for (const [cents, phone] of [
        [50000, '+19175553001'],
        [30000, '+19175553002'],
    ]) {
        const user = await uwsPlan(cents, phone);
        const res = fakeRes();
        await subscriptionController.movePreview({ body: { userId: String(user._id), homeAddress: UWS_MOVE } }, res);
        expect(res.code).toBe(200);
        expect(res.body).toMatchObject({ available: true, nextAmountCents: cents, priceChanges: false });
    }
});

test('a waitlist address edit past the 10th keeps $500; one of the first 10 keeps $300; moving in pays $500', async () => {
    const at = new Date('2026-12-17T18:00:00Z');
    for (let i = 0; i < 10; i++) await unlocks.markCardSaved(await member(i), `pm_${i}`, at);
    expect(await unlocks.regularInForce(UWS)).toBe(true);
    const first = await UnlockMember.findOne({ neighborhood: UWS, status: 'scheduled' });
    expect(first.plan.amountCents).toBe(30000);
    const late = await member(80, { amountCents: 50000 });
    const mover = await member(81, { neighborhood: CHELSEA });

    await unlocks.editMember(first, { homeAddress: UWS_MOVE });
    expect((await UnlockMember.findById(first._id)).plan.amountCents).toBe(30000);
    await unlocks.editMember(late, { homeAddress: UWS_MOVE });
    expect((await UnlockMember.findById(late._id)).plan.amountCents).toBe(50000);
    await unlocks.editMember(mover, { homeAddress: UWS_HOME });
    expect(await UnlockMember.findById(mover._id)).toMatchObject({ neighborhood: UWS, plan: { amountCents: 50000 } });
});

test("a rep's new Upper West Side subscriber past the 10th is $500; elsewhere the table's price", async () => {
    const rep = new mongoose.Types.ObjectId();
    await unlockedNow(UWS, 'Upper West Side');
    await unlockedNow(CHELSEA, 'Chelsea');
    const uws = await unlocks.createRepInvite({ rep, phone: '+19175550150', homeAddress: UWS_HOME, name: 'Test One' });
    expect(uws.member.plan.amountCents).toBe(50000);
    const chelsea = await unlocks.createRepInvite({
        rep,
        phone: '+19175550151',
        homeAddress: { streetAddress: '200 W 20th St', lat: 40.7425, lng: -73.997 },
        name: 'Test Two',
    });
    expect(chelsea.member.plan.amountCents).toBe(30000);
});

test('a $500 plan switching to weekly pays the weekly share of $500; a $300 one, of $300', async () => {
    await unlockedNow(UWS, 'Upper West Side');
    const table = await getTable();
    for (const [cents, phone] of [
        [50000, '+19175553011'],
        [30000, '+19175553012'],
    ]) {
        const user = await uwsPlan(cents, phone);
        const weekly = weeklyFromMonthly(cents, table);
        const res = fakeRes();
        await subscriptionController.changePlan(
            { body: { userId: String(user._id), interval: 'week', expectedAmountCents: weekly } },
            res
        );
        expect(res.code).toBe(200);
        const after = await Subscription.findOne({ user: user._id }).lean();
        expect(after).toMatchObject({ interval: 'week', amountCents: weekly });
        // A second car on it is half of that.
        expect(await extraCarAmountCents(after)).toBe(Math.round(weekly / 2));
    }
});

test("the Link account panel's plan says what a second car on it costs", async () => {
    const planFor = async (user) => {
        const res = fakeRes();
        await accountLinkController.status({ callerUserId: String(user._id), query: {} }, res);
        expect(res.code).toBe(200);
        return res.body.plan;
    };
    expect(await planFor(await uwsPlan(50000, '+19175553021'))).toMatchObject({
        heldBy: 'self',
        interval: 'month',
        extraCarAmountCents: 25000,
    });
    expect(await planFor(await uwsPlan(30000, '+19175553022'))).toMatchObject({ extraCarAmountCents: 15000 });
    // A plan sold before neighborhood pricing ($250, no pricing record): $150.
    const legacy = await User.create({ verified: true, phone: '+19175553023' });
    await Subscription.create({
        user: legacy._id,
        tier: 'home_garage',
        interval: 'month',
        status: 'active',
        amountCents: 25000,
        stripeCustomerId: 'cus_legacy',
        stripeSubscriptionId: 'sub_legacy',
        currentPeriodEnd: new Date(Date.now() + 20 * 86400000),
    });
    expect(await planFor(legacy)).toMatchObject({ extraCarAmountCents: 15000 });
    const none = await User.create({ verified: true, phone: '+19175553024' });
    expect(await planFor(none)).toMatchObject({ heldBy: null, extraCarAmountCents: null });
});
