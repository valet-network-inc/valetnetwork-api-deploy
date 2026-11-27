/**
 * A street-cleaning move is ONE job, and it opens with the car filled in.
 * Run: npx jest sweepMoveOneJob
 *
 * Rishi, Nov 27 2026: "while doing street cleaning moves, after it is
 * completed, and i swipe to complete as well, another request gets created for
 * the same person for either a car retrieval or a key retrieval … swipe to
 * complete should've ended that order." The swipe left the move `parked`, and
 * runAspSweep minted a return leg once the sweep's end time passed:
 *   - Kim Marsar, Nov 25: keys back 17:48:04, swiped 17:48:17, leg 18:08:15.
 *   - Ross Vedder, Nov 25: spot saved 18:07:45 (after the 17:45 end time),
 *     leg 18:08:15, so the key handoff happened on the leg instead.
 *
 * And: "a lot of car's information that i enter on the valet side of the app
 * is not getting stored … the orange ford bronco". It was stored (Ross's
 * account has it, from the valet), but the plan's automatic moves never put it
 * on the order as `suggestedVehicle`, so the valet's car form opened empty on
 * every one of them.
 */

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Order = require('../models/Order');
const User = require('../models/User');
const Subscription = require('../models/Subscription');
const CurbCustody = require('../models/CurbCustody');
const orderController = require('../controllers/orderController');
const scheduler = require('../services/subscriptionScheduler');
const nyTime = require('../services/nyTime');

let mongo;

beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await Order.init();
    await Subscription.init();
}, 60000);

afterAll(async () => {
    await mongoose.disconnect();
    if (mongo) await mongo.stop();
});

afterEach(async () => {
    await Promise.all([
        Order.deleteMany({}),
        User.deleteMany({}),
        Subscription.deleteMany({}),
        CurbCustody.deleteMany({}),
    ]);
});

const MIN = 60 * 1000;
const HOME = { lat: 40.6795, lng: -73.9952, streetAddress: '297 President St' };
const SPOT = { lat: 40.6797, lng: -73.9949, streetAddress: '301 President St' };
const BRONCO = { color: 'Orange', model: 'Ford bronco', licensePlate: 'MHM-8684' };

const mockRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (payload) => { res.body = payload; return res; };
    return res;
};

const mockIo = () => {
    const emits = [];
    return {
        emits,
        emit: (event, payload) => emits.push({ room: null, event, payload }),
        to: (room) => ({ emit: (event, payload) => emits.push({ room, event, payload }) }),
    };
};

let phoneSeq = 5592000000;
const makeUser = (extra = {}) => User.create({
    firstName: extra.isValet ? 'Val' : 'Ross',
    lastName: 'Tester',
    email: `u${new mongoose.Types.ObjectId()}@example.com`,
    phone: String(++phoneSeq),
    verified: true,
    ...extra,
});

/** A covered move the valet has parked: the state the swipe arrives in. */
const parkedMove = (customer, valet, extra = {}) => Order.create({
    customer: customer._id,
    valet: valet._id,
    customerLocation: HOME,
    parkingType: 'street',
    orderType: 'parking',
    duration: 90,
    pickUpTime: new Date(Date.now() - 115 * MIN),
    asp_time: new Date(Date.now() - 25 * MIN),
    status: 'parked',
    totalAmount: 0,
    listPriceCents: 1500,
    creditedValet: true,
    paymentMethod: 'card',
    paymentStatus: 'paid',
    serviceType: 'park-and-hold',
    aspMode: true,
    handoffCode: false,
    conversationId: `conv-${new mongoose.Types.ObjectId()}`,
    vehicle: { ...BRONCO, keyTagNumber: '63' },
    parkingLocation: SPOT,
    parkedAt: new Date(Date.now() - 2 * MIN),
    otp: {
        code: '42',
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * MIN),
        verified: false,
        type: 'return_key',
    },
    ...extra,
});

const update = async (orderId, updates) => {
    const res = mockRes();
    await orderController.updateOrder({ body: { orderId: String(orderId), updates }, io: mockIo() }, res);
    return res;
};

/** "Swipe to finish the job" on a park-and-hold: a bare { status: 'parked' } (hooks/useValetOrder.js). */
const swipe = (orderId) => update(orderId, { status: 'parked' });

describe('a street-cleaning move is one job', () => {
    test('the swipe after the keys went back completes it, and the sweep adds no second job (Kim, Nov 25)', async () => {
        const customer = await makeUser();
        const valet = await makeUser({ isValet: true });
        const move = await parkedMove(customer, valet, {
            asp_time: new Date(Date.now() + 20 * MIN),
            otpVerifiedTimes: { returnKey: new Date() },
        });

        const res = await swipe(move._id);
        expect(res.statusCode).toBe(200);
        const done = await Order.findById(move._id).lean();
        expect(done.status).toBe('completed');
        expect(done.parkClosedAt).toBeTruthy();

        // The sweep's end time passes.
        await orderController.runAspSweep(mockIo(), new Date(Date.now() + 30 * MIN));
        expect(await Order.countDocuments({})).toBe(1);
    });

    test('a spot saved after the end time gets no return job while the valet finishes (Ross, Nov 25)', async () => {
        const customer = await makeUser();
        const valet = await makeUser({ isValet: true });
        const move = await parkedMove(customer, valet, { parkedAt: new Date() });

        await orderController.runAspSweep(mockIo());
        expect(await Order.countDocuments({})).toBe(1);
        const still = await Order.findById(move._id).lean();
        expect(still.status).toBe('parked');
        expect(still.parkClosedAt).toBeFalsy();
        expect(still.linkedOrderId).toBeFalsy();

        // "Keys handed back?" → Confirm, then the swipe.
        await Order.updateOne({ _id: move._id }, { $set: { 'otpVerifiedTimes.returnKey': new Date() } });
        await swipe(move._id);
        expect((await Order.findById(move._id).lean()).status).toBe('completed');
        expect(await Order.countDocuments({})).toBe(1);
    });

    test('a move still open at the end time stays on the valet\'s screen instead of becoming a new job', async () => {
        const customer = await makeUser();
        const valet = await makeUser({ isValet: true });
        const move = await parkedMove(customer, valet, { parkedAt: new Date(Date.now() - 80 * MIN) });

        await orderController.runAspSweep(mockIo());

        expect(await Order.countDocuments({})).toBe(1);
        const open = await Order.findById(move._id).lean();
        expect(open.status).toBe('parked');
        expect(open.parkClosedAt).toBeFalsy();
    });

    test('saving the spot does not complete the move', async () => {
        const customer = await makeUser();
        const valet = await makeUser({ isValet: true });
        const move = await parkedMove(customer, valet, {
            status: 'accepted',
            parkingLocation: undefined,
            parkedAt: undefined,
            otp: undefined,
        });

        const res = await update(move._id, { status: 'parked', parkingLocation: SPOT });
        expect(res.statusCode).toBe(200);
        const saved = await Order.findById(move._id).lean();
        expect(saved.status).toBe('parked');
        expect(saved.parkClosedAt).toBeFalsy();
    });

    test('away mode still gets its return leg', async () => {
        const customer = await makeUser();
        const valet = await makeUser({ isValet: true });
        const move = await parkedMove(customer, valet, { awayMode: true });

        await orderController.runAspSweep(mockIo());

        const parent = await Order.findById(move._id).lean();
        expect(parent.linkedOrderId).toBeTruthy();
        const leg = await Order.findById(parent.linkedOrderId).lean();
        expect(leg.autoBookKey).toBe(`aspreturn:${move._id}`);
    });

    test('a managed car\'s move keeps its return leg, and its swipe stays a close-out', async () => {
        const customer = await makeUser();
        const valet = await makeUser({ isValet: true });
        const sub = new mongoose.Types.ObjectId();
        const move = await parkedMove(customer, valet, {
            coveredBySubscription: sub,
            keysBorrowed: true,
            otpVerifiedTimes: { returnKey: new Date() },
        });
        await CurbCustody.collection.insertOne({
            customer: customer._id,
            subscription: sub,
            tier: 'valet_anywhere',
            currentOrder: move._id,
            orderChain: [move._id],
            state: 'armed',
            keysWith: 'customer',
            openedAt: new Date(),
        });

        await swipe(move._id);
        const closed = await Order.findById(move._id).lean();
        expect(closed.status).toBe('parked');
        expect(closed.parkClosedAt).toBeTruthy();

        await orderController.runAspSweep(mockIo());
        expect((await Order.findById(move._id).lean()).linkedOrderId).toBeTruthy();
    });
});

describe('the plan\'s automatic moves open the valet\'s car form filled', () => {
    const THU_1130 = { weekday: 4, hour: 11, minute: 30 };
    const OCCURRENCE = nyTime.nextNyOccurrence(THU_1130, new Date('2026-09-07T12:00:00Z'));
    const IN_WINDOW = new Date(OCCURRENCE.getTime() - 20 * MIN);

    test('the account\'s car goes on the move as suggestedVehicle, never as vehicle', async () => {
        const customer = await makeUser({
            vehicles: [{ ...BRONCO, source: 'valet', at: new Date() }],
            vehicle: { ...BRONCO, source: 'valet', at: new Date() },
        });
        await Subscription.create({
            user: customer._id,
            tier: 'street_cleaning',
            interval: 'month',
            status: 'active',
            amountCents: 5000,
            movesPerWeek: 1,
            stripeSubscriptionId: `sub_test_${phoneSeq++}`,
            currentPeriodEnd: new Date(IN_WINDOW.getTime() + 20 * 24 * 60 * MIN),
            aspSchedule: { address: HOME, days: [THU_1130], source: 'onboarding' },
        });

        await scheduler.tick({ io: mockIo(), now: IN_WINDOW, notify: async () => {} });

        const minted = await Order.findOne({ customer: customer._id }).lean();
        expect(minted).toBeTruthy();
        expect(minted.suggestedVehicle).toMatchObject(BRONCO);
        // A filled colour would skip the valet's "Add the car" step and photo.
        expect(minted.vehicle && minted.vehicle.color).toBeFalsy();
    });
});
