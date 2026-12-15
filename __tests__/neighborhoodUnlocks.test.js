/**
 * Neighborhood unlocks: the one place a waiting customer is charged
 * (spec v2, 9-10).
 *
 * Run: npx jest neighborhoodUnlocks
 *
 *   - 10 with a card saved unlock it; the 9th doesn't
 *   - plans start 3 days later at 8 AM New York
 *   - nothing is charged before then, and each member exactly once after,
 *     however many ticks run
 *   - someone joining after the unlock waits for the same start date
 *
 * Stripe is a stub that records every subscription it is asked to create.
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
const operatorAlert = require('../services/operatorAlert');
const realtime = require('../services/realtime');

const CHELSEA = 'manhattan-chelsea';
let created;
let mongo;

function stubStripe() {
    created = [];
    stripeClient.set({
        prices: {
            // The catalog's anchor price names the product new amounts are minted on.
            list: async ({ lookup_keys: keys }) =>
                keys && keys[0] === 'vn_home_garage_monthly'
                    ? { data: [{ id: 'price_anchor', active: true, product: 'prod_garage' }] }
                    : { data: [] },
            search: async () => ({ data: [] }),
            create: async (p) => ({ id: `price_${p.unit_amount}`, ...p }),
        },
        subscriptions: {
            create: async (params, opts) => {
                created.push({ params, opts });
                return {
                    id: `sub_${created.length}`,
                    status: 'active',
                    current_period_start: 1,
                    current_period_end: 2,
                    latest_invoice: { id: `in_${created.length}`, amount_paid: 52500, status: 'paid' },
                };
            },
        },
        paymentMethods: { retrieve: async () => ({ card: { brand: 'visa', last4: '4242' } }) },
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
    operatorAlert.raise.mockClear();
    realtime.toUser.mockClear();
});

async function waitingMember(i, status = 'pending_card') {
    const user = await User.create({ verified: true, phone: `+1917555${String(1000 + i)}` });
    return UnlockMember.create({
        neighborhood: CHELSEA,
        borough: 'Manhattan',
        neighborhoodName: 'Chelsea',
        source: 'self',
        status,
        user: user._id,
        liveUser: user._id,
        plan: { tier: 'home_garage', interval: 'month', amountCents: 52500, commissionCents: 10000 },
        homeAddress: { streetAddress: `${200 + i} W 20th St`, lat: 40.7425, lng: -73.997 },
        stripeCustomerId: `cus_${i}`,
    });
}

test('ten cards unlock Chelsea; plans start three days later at 8 AM ET; one charge each', async () => {
    // Fri Oct 9 2026, 2 PM ET.
    const unlockAt = new Date('2026-10-09T18:00:00Z');
    for (let i = 0; i < 9; i++) await unlocks.markCardSaved(await waitingMember(i), `pm_${i}`, unlockAt);
    expect(await NeighborhoodUnlock.findOne({ key: CHELSEA, unlockedAt: { $exists: true } })).toBeNull();
    expect(await UnlockMember.countDocuments({ status: 'waiting' })).toBe(9);

    await unlocks.markCardSaved(await waitingMember(9), 'pm_9', unlockAt);
    const hood = await NeighborhoodUnlock.findOne({ key: CHELSEA });
    // Mon Oct 12, 8 AM EDT.
    expect(hood.startsAt.toISOString()).toBe('2026-10-12T12:00:00.000Z');
    expect(operatorAlert.raise).toHaveBeenCalledTimes(1);
    expect(await UnlockMember.countDocuments({ status: 'scheduled' })).toBe(10);
    expect(created).toHaveLength(0);

    // Someone saves a card after the unlock, before the start: same day.
    await unlocks.markCardSaved(await waitingMember(10), 'pm_10', new Date('2026-10-10T15:00:00Z'));
    const late = await UnlockMember.findOne({ 'homeAddress.streetAddress': '210 W 20th St' });
    expect(late.status).toBe('scheduled');
    expect(late.startsAt.toISOString()).toBe('2026-10-12T12:00:00.000Z');

    // A minute before 8 AM: nothing.
    await unlocks.tick({ now: new Date('2026-10-12T11:59:00Z') });
    expect(created).toHaveLength(0);

    // 8 AM, twice at once, then again: eleven charges, never more.
    const at8 = new Date('2026-10-12T12:00:30Z');
    await Promise.all([unlocks.tick({ now: at8 }), unlocks.tick({ now: at8 })]);
    await unlocks.tick({ now: new Date('2026-10-12T12:30:00Z') });
    expect(created).toHaveLength(11);
    expect(new Set(created.map((c) => c.opts.idempotencyKey)).size).toBe(11);
    expect(created.every((c) => c.params.off_session && c.params.payment_behavior === 'error_if_incomplete')).toBe(true);
    expect(await UnlockMember.countDocuments({ status: 'active' })).toBe(11);
    expect(await Subscription.countDocuments({ status: 'active' })).toBe(11);
});

test('a member without a saved card is never charged, and nothing re-locks', async () => {
    const unlockAt = new Date('2026-10-09T18:00:00Z');
    for (let i = 0; i < 10; i++) await unlocks.markCardSaved(await waitingMember(i), `pm_${i}`, unlockAt);
    const noCard = await waitingMember(20);
    await unlocks.tick({ now: new Date('2026-10-13T12:00:00Z') });
    expect(created).toHaveLength(10);
    expect((await UnlockMember.findById(noCard._id)).status).toBe('pending_card');
    await UnlockMember.updateMany({ status: 'active' }, { $set: { status: 'cancelled' } });
    expect((await unlocks.stateFor(CHELSEA)).unlocked).toBe(true);
});

test('everyone waiting hears each new card, the unlock, and their own start, live', async () => {
    const unlockAt = new Date('2026-10-09T18:00:00Z');
    const members = [];
    for (let i = 0; i < 3; i++) members.push(await waitingMember(i));
    // A member whose plan is already running hears nothing about the count.
    const onPlan = await waitingMember(30, 'active');

    await unlocks.markCardSaved(members[0], 'pm_0', unlockAt);
    await unlocks.markCardSaved(members[1], 'pm_1', unlockAt);
    // The second card: all three waiting users hear "2 of 10" (onPlan counts too: 3).
    const second = realtime.toUser.mock.calls.slice(-3);
    expect(second.map((c) => String(c[0])).sort()).toEqual(members.map((m) => String(m.user)).sort());
    expect(second.every((c) => c[1] === 'waitlistUpdated' && c[2].reason === 'count' && c[2].count === 3 && c[2].needed === 10)).toBe(true);
    expect(realtime.toUser.mock.calls.some((c) => String(c[0]) === String(onPlan.user))).toBe(false);

    // Seven more (with the one already on a plan, ten): the unlock, and the event says so.
    for (let i = 3; i < 10; i++) await unlocks.markCardSaved(await waitingMember(i), `pm_${i}`, unlockAt);
    const last = realtime.toUser.mock.calls[realtime.toUser.mock.calls.length - 1][2];
    expect(last).toMatchObject({ reason: 'unlocked', unlocked: true, count: 10 });
    expect(new Date(last.startsAt).toISOString()).toBe('2026-10-12T12:00:00.000Z');

    // The start: each of the nine with a card hears their own plan began.
    realtime.toUser.mockClear();
    await unlocks.tick({ now: new Date('2026-10-12T12:00:30Z') });
    const started = realtime.toUser.mock.calls.filter((c) => c[2].reason === 'started');
    expect(started).toHaveLength(9);

    // Someone leaves a waitlist with a card behind it: the rest hear the count drop.
    const other = 'manhattan-soho';
    const a = await waitingMember(40);
    const b = await waitingMember(41);
    await UnlockMember.updateMany({ _id: { $in: [a._id, b._id] } }, { $set: { neighborhood: other } });
    await unlocks.markCardSaved(await UnlockMember.findById(a._id), 'pm_a', unlockAt);
    await unlocks.markCardSaved(await UnlockMember.findById(b._id), 'pm_b', unlockAt);
    realtime.toUser.mockClear();
    await unlocks.endMember(await UnlockMember.findById(a._id), 'left');
    expect(realtime.toUser.mock.calls).toHaveLength(1);
    expect(String(realtime.toUser.mock.calls[0][0])).toBe(String(b.user));
    expect(realtime.toUser.mock.calls[0][2]).toMatchObject({ neighborhood: other, reason: 'count', count: 1 });
});

test("joining on your own closes a rep's open invite to your number", async () => {
    const rep = new mongoose.Types.ObjectId();
    const invite = await UnlockMember.create({
        neighborhood: CHELSEA, borough: 'Manhattan', neighborhoodName: 'Chelsea', source: 'rep', status: 'invited', rep,
        contact: { name: 'Sam', phone: '9175551005' },
        plan: { tier: 'home_garage', interval: 'month', amountCents: 52500, commissionCents: 10000 },
        homeAddress: { streetAddress: '205 W 20th St', lat: 40.7425, lng: -73.997 }, inviteToken: 'tok-close',
    });
    const other = await UnlockMember.create({
        neighborhood: CHELSEA, borough: 'Manhattan', neighborhoodName: 'Chelsea', source: 'rep', status: 'invited', rep,
        contact: { name: 'Someone else', phone: '9175559999' },
        plan: { tier: 'home_garage', interval: 'month', amountCents: 52500, commissionCents: 10000 },
        homeAddress: { streetAddress: '206 W 20th St', lat: 40.7425, lng: -73.997 }, inviteToken: 'tok-keep',
    });
    // waitingMember(5) is +19175551005: the invited number, joining on their own.
    await unlocks.markCardSaved(await waitingMember(5), 'pm_5', new Date('2026-10-09T18:00:00Z'));
    const closed = await UnlockMember.findById(invite._id).lean();
    expect(closed).toMatchObject({ status: 'left', endedBecause: 'joined_elsewhere' });
    expect((await UnlockMember.findById(other._id).lean()).status).toBe('invited');
});

test('the Upper West Side never starts before Sat Jan 9 2027, 8 AM ET', async () => {
    const UWS = 'manhattan-upper-west-side';
    // Tue Dec 15 2026, 10 AM ET: 3 days later is Fri Dec 18, but the floor holds it to Jan 9, 8 AM EST.
    const dec15 = new Date('2026-12-15T15:00:00Z');
    expect(unlocks.startDateAfter(dec15, UWS).toISOString()).toBe('2027-01-09T13:00:00.000Z');
    // Past the floor it's the usual 3 days: Fri Jan 8 → Mon Jan 11.
    expect(unlocks.startDateAfter(new Date('2027-01-08T15:00:00Z'), UWS).toISOString()).toBe('2027-01-11T13:00:00.000Z');
    // Every other neighborhood keeps 3 days.
    expect(unlocks.startDateAfter(dec15, CHELSEA).toISOString()).toBe('2026-12-18T13:00:00.000Z');
    expect(unlocks.startDateAfter(dec15).toISOString()).toBe('2026-12-18T13:00:00.000Z');

    const uwsMember = async (i) => {
        const m = await waitingMember(i);
        await UnlockMember.updateOne({ _id: m._id }, { $set: { neighborhood: UWS, neighborhoodName: 'Upper West Side' } });
        return UnlockMember.findById(m._id);
    };
    // Nine cards on Dec 15: the 10th person's screen says Jan 9.
    for (let i = 0; i < 9; i++) await unlocks.markCardSaved(await uwsMember(i), `pm_${i}`, dec15);
    const tenth = await uwsMember(9);
    const view = await unlocks.memberView(tenth, dec15);
    expect(view.variant).toBe('last');
    expect(view.copy.fine).toBe('Plans start Saturday, Jan 9.');

    // The 10th card on Dec 15 unlocks it for Jan 9, not Dec 18.
    await unlocks.markCardSaved(tenth, 'pm_9', dec15);
    const hood = await NeighborhoodUnlock.findOne({ key: UWS });
    expect(hood.startsAt.toISOString()).toBe('2027-01-09T13:00:00.000Z');
    expect(operatorAlert.raise.mock.calls[0][0].payload.Starts).toBe('2027-01-09T13:00:00.000Z');
    expect(await UnlockMember.countDocuments({ neighborhood: UWS, status: 'scheduled', startsAt: hood.startsAt })).toBe(10);

    // 8 AM Dec 18, the old start, charges nothing. 8 AM Jan 9 charges all ten.
    await unlocks.tick({ now: new Date('2026-12-18T13:00:30Z') });
    expect(created).toHaveLength(0);
    await unlocks.tick({ now: new Date('2027-01-09T13:00:30Z') });
    expect(created).toHaveLength(10);
});
