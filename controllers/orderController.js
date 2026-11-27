const { newHandoffCode } = require('../services/handoffCode');
const dotenv = require('dotenv');
dotenv.config({ path: `.env.${process.env.NODE_ENV}` });
const Order = require('../models/Order');
const curbCustody = require('../services/curbCustody');
const { copyOrderCarToAccount, suggestedVehicleFor, normalizeVehicle } = require('../services/accountVehicle');
const User = require('../models/User');
const Event = require('../models/Event');
const subscriptionService = require('../services/subscriptionService');
const giftBalance = require('../services/giftBalance');
const cleaningSchedule = require('../services/cleaningSchedule');
const orderPricing = require('../services/orderPricing');
// Linked accounts: who else may see and act on a customer's orders, and the
// one place customer-room order events fan out to both of them.
const accountLinks = require('../services/accountLinks');
const { emitToHousehold } = accountLinks;
const axios = require('axios');
const stripeModule = require('stripe');
const stripe = process.env.STRIPE_API_KEY ? stripeModule(process.env.STRIPE_API_KEY) : null;

// OTP Expiry Constants (in milliseconds)
// const OTP_EXPIRY_ORDER_CREATION = 4 * 60 * 60 * 1000; // 4 hours
// const OTP_EXPIRY_RETURN_KEY = 4 * 60 * 60 * 1000; // 4 hours
// const OTP_EXPIRY_PARKING_LOCATION = 4 * 60 * 60 * 1000; // 4 hours

// Deposit taken when an away booking's price can't be known yet (the valet
// still has to read the sign). Charged at booking, credited against the
// final price. Stripe's USD minimum charge is $0.50, so $1 is the smallest
// round amount that always goes through.
const AWAY_DEPOSIT_CENTS = 100;

// A client quoting a different price than the server computed is either a
// stale app reading old prices or someone editing the request. Both want a
// human, so it goes to Slack when SLACK_WEBHOOK_URL is set. Fire-and-forget:
// alerting must never be able to fail a booking.
const notifyPriceMismatch = ({ customer, clientCents, serverCents, basis }) => {
    const url = process.env.SLACK_WEBHOOK_URL;
    if (!url) return;
    const money = (c) => `$${(c / 100).toFixed(2)}`;
    axios
        .post(url, {
            text:
                `:rotating_light: Price mismatch on createOrder — charged the server price.\n` +
                `customer \`${customer}\` · ${basis}\n` +
                `client said ${money(clientCents)}, server says ${money(serverCents)}`,
        })
        .catch((err) => console.error('Slack price-mismatch alert failed:', err.message));
};

const OTP_EXPIRY_ORDER_CREATION = 30 * 24 * 60 * 60 * 1000; // 30 days
const OTP_EXPIRY_RETURN_KEY = 30 * 24 * 60 * 60 * 1000; // 30 days
const OTP_EXPIRY_PARKING_LOCATION = 30 * 24 * 60 * 60 * 1000; // 30 days

// What a job is worth for valet pay. Subscription-covered orders charge the
// customer $0 but carry the per-use value in listPriceCents — the valet is
// paid from that, exactly as if the customer had paid per-use. Event-code
// free orders stay unpaid (unchanged behavior).
// A $0 order is not automatically $0 of work. Subscription coverage already
// recorded what the move was worth so the valet still got their cut; a promo
// code that zeroes the customer's fee has exactly the same shape, so the
// source of the stamp no longer matters — only that one is there.
const valetPayBaseCents = (order) =>
    order.totalAmount > 0
        ? order.totalAmount
        : order.listPriceCents > 0
        ? order.listPriceCents
        : 0;
exports.valetPayBaseCents = valetPayBaseCents;

// --- Retrieval lifecycle -----------------------------------------------------
//
// A retrieval order runs `pending` -> `accepted` -> `completed`. It never
// passes through `in-progress` (the valet app writes that only on parks), but
// both spellings are listed so a hand-edited or legacy order still counts as
// live rather than quietly allowing a duplicate dispatch.
const RETRIEVAL_LIVE_STATUSES = [
    'pending',
    'accepted',
    'in-progress',
    'in_progress',
];

// --- What still sits on a valet's plate --------------------------------------
//
// A valet can hold several jobs at once, so "am I busy" is a count, not a
// yes/no. `hasActiveOrder` (what the app lists) and `acceptOrder` (the
// concurrency cap) both read this one query so the two can never disagree
// about which orders count as open.
//
//   • 'accepted' / 'in_progress' — actively driving / on the job.
//   • 'parked' for non-Enterprise, but only until the valet closes the job out
//     with "Swipe to End Order" (`parkClosedAt`). Gating on the key-handoff
//     stamp instead took the order off their screen one step early and
//     stranded it with nobody able to move it.
//   • Enterprise dispatches: valet is free as soon as parking completes (front
//     desk holds keys), so 'parked' is excluded for Enterprise.
const valetActiveOrderQuery = (valetId) => ({
    valet: valetId,
    paymentStatus: 'paid',
    $or: [
        { status: { $in: ['accepted', 'in_progress', 'in-progress'] } },
        {
            status: 'parked',
            parkClosedAt: { $exists: false },
            $or: [
                { endCustomerName: { $exists: false } },
                { endCustomerName: '' },
                { endCustomerName: null },
            ],
        },
    ],
});

// --- What a CUSTOMER has in flight -------------------------------------------
//
// One order at a time, which `createOrder` enforces. `hasActiveOrder` answers
// the app's home screen from this, and the doorman link
// (controllers/shareController.js) resolves its customer-scoped token through
// the same query — the link has to land on exactly the order the customer's
// own phone is showing, or the two are looking at different handoffs.
const customerActiveOrderQuery = (userId) => ({
    customer: userId,
    status: {
        $in: ['pending', 'accepted', 'in_progress', 'parked'],
    },
    paymentStatus: 'paid',
    // A park the valet has closed out is NOT "in flight" to this query, and
    // never has been: it used to sit on a status this query didn't list, so
    // the customer app learned to find it in the orders list instead and shows
    // it as the keys-held ticket. Keep that shape. Answering with it here
    // hands shipped builds a case they have never seen from this endpoint, and
    // their home screen renders the keys-held ticket for a frame and then
    // replaces it with the generic in-progress one.
    parkClosedAt: { $exists: false },
});

/**
 * The same order document with the live handoff code taken out of it.
 *
 * `otp.code` is the number that releases a car. Several endpoints in this file
 * answer with whole Order documents and none of them ask who is calling, so
 * until now the code sat on the open internet: `getPendingOrders` published it
 * beside the customer's ObjectId, and `updateValetLocation` echoed it back to
 * anyone who posted an order id at it.
 *
 * The `otp` OBJECT stays. Shipped 2.2.0 reads its presence rather than its
 * contents in two places — `arrivalRequiresOtp = !!displayOrder?.otp` and the
 * key-return gate beside it, screens/valet/valetorder/ValetOrderScreen.js:325
 * and :369 — and `displayOrder` is the pending-feed document until the valet
 * accepts (hooks/useValetOrder.js:112). Deleting the whole object would take
 * the code ritual off the valet's screen for the jobs he has not accepted yet.
 *
 * Reads through `toJSON()` rather than `toObject()` so the old-dialect status
 * translation still happens; shipped builds are the reason that exists.
 */
const withoutOtpCode = (order) => {
    if (!order) return order;
    const plain = typeof order.toJSON === 'function' ? order.toJSON() : { ...order };
    if (plain.otp && typeof plain.otp === 'object') {
        // When we are keeping the keys there is no key return, so the code
        // staged on this order belongs to a handoff nobody will walk. Shipped
        // valet builds decide "does this job still owe an OTP" with a bare
        // `!!order.otp` (ValetOrderScreen), and their own test for keys-stay is
        // narrower than the server's — it wants `coveredBySubscription`, which
        // the SECOND park of a day does not have even though the park is still
        // indefinite and the keys still stay. The two disagreed and the job
        // could not be closed: an OTP was demanded that no surface can mint,
        // so it never left the valet's screen and the customer stayed "in
        // flight". Removing the husk answers that question correctly on every
        // phone already out there. The code itself was already stripped below,
        // so nothing that works today reads what this drops.
        if (plain.keysStayWithValet) {
            delete plain.otp;
            return plain;
        }
        plain.otp = { ...plain.otp };
        delete plain.otp.code;
    }
    return plain;
};

/**
 * The only fields a client may name in `updateOrder`.
 *
 * This endpoint used to pass the caller's `updates` object straight into
 * `findByIdAndUpdate`, so anyone who knew an orderId — and `getPendingOrders`
 * hands those out unauthenticated — could set ANY field on the document.
 * `totalAmount` was the expensive one: `valetPayBaseCents` reads it, and the
 * completion hook pays 70% of it into a valet's withdrawable balance, so a
 * stranger could mint themselves money. `paymentStatus` bought a free valet,
 * `otp` bought somebody's car, and `parkingLocation` could hide a car we are
 * holding on a block nobody then sweeps.
 *
 * Everything the shipped clients actually send is here: the valet sends
 * `status` and `parkingLocation`, the customer sends `review`. The rest are
 * kept for older builds and for fields that are merely descriptive. Money,
 * identity, custody and OTP are deliberately absent and must stay that way —
 * they are set by the server or not at all.
 */
// A { lat, lng, streetAddress } from a client, or null when it isn't one.
// Only finite coordinates inside the planet's range get stored.
const cleanPoint = (p) => {
    if (!p || typeof p !== 'object') return null;
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    const streetAddress = typeof p.streetAddress === 'string' ? p.streetAddress.slice(0, 300) : undefined;
    return streetAddress ? { lat, lng, streetAddress } : { lat, lng };
};

const CLIENT_WRITABLE_ORDER_FIELDS = new Set([
    'status',
    'parkClosed',
    'parkClosedAt',
    'parkingLocation',
    'review',
    'vehicle',
    // The car the user expects us to find, set from their live trip before the
    // valet has noted one (Nov 4 2026). Not `vehicle`: a colour there skips the
    // valet's "Add the car" step and its pre-pickup photo.
    'suggestedVehicle',
    'notes',
    'parkingNotes',
    'customerLocation',
]);

// Safety valve against one valet hoovering the whole board — not a queue depth
// we expect anyone to hit. Set VALET_MAX_ACTIVE_ORDERS to another number to
// widen it, or to 0 for no cap at all.
const valetMaxActiveOrders = () => {
    const parsed = Number.parseInt(process.env.VALET_MAX_ACTIVE_ORDERS ?? '5', 10);
    return Number.isFinite(parsed) ? parsed : 5;
};

/**
 * Has the retrieval valet physically taken the keys?
 *
 * The retrieval has two OTP beats (see `verifyOTP`): beat 1 is the valet
 * proving who they are and taking the keys, beat 2 is the customer claiming
 * the car back. Beat 1 stamps `otpVerifiedTimes.returnKey`, so that stamp is
 * the moment custody moves — and the moment "cancel" stops being a thing the
 * app can do on its own. Past it, someone is holding keys to a car and the
 * only correct move is to talk to them.
 *
 * Street-cleaning (ASP) legs are the exception that stamp nothing: the valet
 * kept the keys straight through the sweep, so `checkAspOrders` mints the
 * return leg pre-`accepted` with no beat 1 at all. Custody was never handed
 * back, so those are in-custody from birth. Read it off the leg itself when
 * it's flagged, and off the parent for legs minted before it was.
 */
/**
 * Record the keys-collected handoff on the chat document too.
 *
 * The valet's "return the key" button is gated on `parkHoldCollectVerified` in
 * the conversation, and until now the ONLY writer of that flag was the
 * customer's app, on a best-effort call whose errors are swallowed. When that
 * write didn't land — a missing conversation id, a dropped request — the order
 * verified fine on this side and the valet's button stayed grey forever, with
 * no error surfaced to anyone and no way to finish the job. Seen in production
 * 2026-08-11.
 *
 * The server knows the same fact at the same moment, so write it here. Clients
 * still write it (harmless, idempotent); this is the copy that can't go
 * missing. Best-effort by design: a chat-side failure must never fail an OTP
 * the customer just completed, but it IS logged rather than swallowed.
 */
const markCollectVerifiedOnConversation = async (order) => {
    const conversationId = order?.conversationId;
    if (!conversationId) {
        console.warn(
            'Collect OTP verified but order has no conversationId — the valet key button cannot unlock:',
            String(order?._id)
        );
        return;
    }
    try {
        const admin = require('firebase-admin');
        await admin
            .firestore()
            .collection('conversations')
            .doc(String(conversationId))
            .set(
                { parkHoldCollectVerified: true, collectOtpVerified: true },
                { merge: true }
            );
        console.log('Collect-verified flag written to conversation', conversationId);
    } catch (err) {
        console.error(
            'Failed to write collect-verified flag to conversation',
            conversationId,
            '-',
            err.message
        );
    }
};

const retrievalHasCustody = async (order) => {
    if (order?.orderType !== 'retrieval') return false;
    // Handing back keys we were already holding. There is no pickup to stamp,
    // because nothing was ever collected — the valet has had them since the
    // park. Without this the shared handoffWindow reads it as beat 1 and hands
    // the CUSTOMER a keypad for a code they are supposed to be reading aloud,
    // which stalls the handoff at the door with both people staring at a screen.
    if (order?.keyDeliveryOnly) return true;
    // Booked while we held the keys, so the valet went straight to the car.
    if (order?.bornInCustody) return true;
    // Beat 1 stamps a different field depending on how the retrieval was born.
    // A LINKED one comes from `createRetrievalOrder`, whose OTP is minted
    // `type: 'return_key'` -> stamps `returnKey`. A STANDALONE $5 one comes
    // from `createOrder`, which always mints `type: 'order_creation'` ->
    // stamps `orderCreation`. Same physical moment, two field names; reading
    // only the first left every standalone retrieval cancellable (and fully
    // refundable) while the valet was already driving the car back.
    if (order?.otpVerifiedTimes?.returnKey) return true;
    if (order?.otpVerifiedTimes?.orderCreation) return true;
    if (order?.aspMode) return true;
    if (order?.linkedOrderId) {
        try {
            // Legacy sweep legs, minted before `aspMode` was stamped on the leg
            // itself. Match ONLY those: a customer who manually asks for their
            // car back from an ASP park creates an ordinary retrieval against
            // an ASP parent, and that one is theirs to cancel. The cron's leg is
            // the one the parent points back at and flagged when it made it.
            const parent = await Order.findById(order.linkedOrderId).select(
                'aspMode aspOrderCreated linkedOrderId'
            );
            if (
                parent?.aspMode &&
                parent?.aspOrderCreated &&
                String(parent.linkedOrderId || '') === String(order._id)
            ) {
                return true;
            }
        } catch (err) {
            console.error('Custody parent lookup failed:', err.message);
        }
    }
    return false;
};

/**
 * Was this retrieval BORN holding the keys?
 *
 * A different question from `retrievalHasCustody`, and the difference is the
 * whole reason this exists. That one answers "does somebody have the keys
 * right now", which is what the cancel gate and the doorman screen need. This
 * one answers "did this leg ever have a beat 1 to be between" — which is what
 * `verifyOTP` needs before it decides whether the code just typed was the
 * first of two handoffs or the only one.
 *
 * Only the sweep's own return leg is born in custody: the valet took the keys
 * at 8am, kept them through the move, and `checkAspOrders` mints the leg for
 * him already accepted with no collection beat at all. Its single handoff is
 * the one at the end, so re-minting a code when it verifies puts a live number
 * on the doorman's screen after the car, the keys and the valet have all gone.
 *
 * Read off THE LEG, from the two marks the sweep stamps on the document it
 * creates: `aspMode`, carried onto the leg deliberately, and `autoBookKey`,
 * which is `aspreturn:<parent id>` and is written by nothing else.
 *
 * Deliberately NOT `retrievalHasCustody`. That helper ends in an inference
 * about the PARENT — `aspMode && aspOrderCreated && parent.linkedOrderId
 * points back at me` — which is sound for its own question and wrong for this
 * one, because a customer who asks for her car back from a sweep-touched park
 * gets an ordinary two-beat retrieval and `createRetrievalOrder` re-points the
 * parent's `linkedOrderId` at it. That retrieval then matched the inference,
 * skipped its re-mint, and verified both of its beats against the same six
 * digits — which is exactly the reuse the re-mint was written to close: anyone
 * who overheard the valet at the curb could claim the car at the end.
 *
 * A legacy sweep leg carrying neither mark falls through to `false` and gets a
 * fresh code it has no second beat to spend. That is the safe side of the
 * trade — a stale number on a screen, against a car that opens to a code a
 * stranger heard — and nothing minted since the flags landed lacks them.
 *
 * Synchronous: everything it reads is on the document already.
 */
/**
 * A street-cleaning move is ONE job (Rishi, Nov 27 2026: "swipe to complete
 * should've ended that order").
 *
 * The valet takes the keys, moves the car, saves the spot, hands the keys back
 * on this same order and swipes. Until now the swipe left the move `parked`,
 * and `runAspSweep` minted a return leg once the sweep's end time passed: a
 * second job on the valet's screen for a key return that had already
 * happened, 30 seconds to 20 minutes after they finished (Ross Vedder, Kim
 * Marsar, Louisa Roeder, Romain Lapeyre, Melina Flabiano, Nov 13-25). Return
 * codes last 30 days, so nothing on the move goes stale while the valet works
 * it; the leg added nothing.
 *
 * Two kinds keep the leg:
 *   - away mode: the valet holds that car for days and the leg is the return;
 *   - a managed car's move (curbSweepDispatcher.bookMove): its custody row
 *     points at the move and hops through the leg to re-arm at the new spot.
 */
const isPlainSweepMove = (order) =>
    !!(order && order.aspMode && !order.awayMode && order.orderType === 'parking');

const custodyFollowsMove = async (order) => {
    const customerId = order && order.customer && (order.customer._id || order.customer);
    const custody = await curbCustody.openFor(customerId);
    return !!(custody && custody.currentOrder && String(custody.currentOrder) === String(order._id));
};

const retrievalBornInCustody = (order) => {
    if (order?.orderType !== 'retrieval') return false;
    // We were already holding the keys when this was booked, so there is no
    // beat 1 to be between — the valet walks to the car, not to the customer.
    // Stamped at creation because the question is about the custody row and
    // this function has to answer off the document alone.
    if (order?.bornInCustody) return true;
    // Handing the keys back is a single handoff by definition. The car is not
    // moving; there is nothing to collect first.
    if (order?.keyDeliveryOnly) return true;
    if (order?.aspMode) return true;
    return String(order?.autoBookKey || '').startsWith('aspreturn:');
};

/**
 * The order that owns the live key-return handoff for `order`.
 *
 * The ASP sweep mints its return leg on the PARENT'S conversation — it has to,
 * the leg never passes through `acceptOrder` so nothing else would ever give
 * it a thread. That leaves two live orders on one chat, each carrying a
 * `return_key` OTP: the parent's, minted by `updateCarLocation` when the car
 * was parked and dead the moment the leg took the handoff over, and the leg's,
 * which is the one the customer's app shows (`hasActiveOrder` drops the parent
 * once `parkClosedAt` is stamped). The valet app binds its modal to whichever
 * of the two it finds first, so the customer reads out one number and the app
 * checks it against the other — a correct code coming back "Invalid OTP".
 *
 * Follow the link instead of trusting the id the client sent. Only the sweep's
 * leg shares a conversation with its parent, so that shared thread is the
 * condition: a customer-booked retrieval gets its own on accept and nothing
 * here reaches into it.
 *
 * Returns null when `order` already is the right document.
 */
const liveKeyReturnLeg = async (order) => {
    if (!order || !order.linkedOrderId) return null;
    if (order.orderType === 'retrieval') return null;
    if (!order.conversationId) return null;
    try {
        const leg = await Order.findById(order.linkedOrderId);
        if (!leg || leg.orderType !== 'retrieval') return null;
        if (String(leg.conversationId || '') !== String(order.conversationId)) return null;
        if (['cancelled', 'completed'].includes(leg.status)) return null;
        if (!leg.otp || !leg.otp.code || leg.otp.type !== 'return_key') return null;
        return leg;
    } catch (err) {
        console.error('Key-return leg lookup failed:', err.message);
        return null;
    }
};

/**
 * Put a parking order back the way it was before its retrieval was requested.
 *
 * A parked car is parked: the only status a cancelled retrieval can restore is
 * 'parked'. (Enterprise is the one flow that moves the park off it — to
 * 'completed' — when the retrieval starts, so that's what this undoes.)
 *
 * Returns the restored parking order, or null if there was nothing to restore.
 */
const restoreParkingAfterRetrievalCancel = async (retrievalOrder) => {
    if (retrievalOrder?.orderType !== 'retrieval' || !retrievalOrder?.linkedOrderId) {
        return null;
    }
    try {
        const parking = await Order.findById(retrievalOrder.linkedOrderId);
        if (!parking) return null;

        // Don't resurrect a park the customer already closed out some other
        // way (completed via the valet, cancelled, etc.).
        if (['cancelled', 'completed'].includes(parking.status)) {
            const stillLinked = String(parking.linkedOrderId || '') ===
                String(retrievalOrder._id);
            // Enterprise flips the park to 'completed' when retrieval starts,
            // so a completed-and-still-linked park IS ours to restore.
            if (!(parking.status === 'completed' && stillLinked)) {
                await Order.findByIdAndUpdate(parking._id, {
                    $unset: { linkedOrderId: '' },
                });
                return null;
            }
        }

        const restored = await Order.findByIdAndUpdate(
            parking._id,
            {
                status: 'parked',
                $unset: { linkedOrderId: '' },
            },
            { new: true }
        );
        console.log(
            'Restored parking order',
            parking._id.toString(),
            'to parked after retrieval cancel'
        );
        return restored;
    } catch (err) {
        console.error(
            'Failed to restore parking order after retrieval cancel:',
            err.message
        );
        return null;
    }
};

exports.createOrder = async (req, res) => {
    const {
        customer,
        customerLocation,
        parkingType,
        duration,
        pickUpTime,
        paymentMethod,
        totalAmount,
        orderType,
        paymentIntentId,
        eventCode,
        isFreeService,
        serviceType,
        aspMode,
        carWatch, // Car Watch add-on ($1/hr) — valet keeps eyes on the parked car
        carWatchAmount, // Car Watch portion of totalAmount, in cents
        endCustomerName,
        endCustomerPhone,
        vehicle, // { licensePlate, color?, model?, keyTagNumber? } — optional at create time
        awayMode, // multi-day hold: keys collected once, returned at awayEndTime
        awayDays, // street-cleaning slots to move the car for while away
        awayEndTime, // when the customer is back — becomes asp_time (the auto-return moment)
        awayService, // 'moves' (per-move, reconciled on schedule set) | 'hold' (per-day, paid up front)
        carLocation, // park: where the car stands when it isn't where the keys change hands
        keysLocation, // move / away: where to meet for the keys when that isn't the car
    } = req.body;

    try {
        console.log('Creating order with data:', {
            customer,
            customerLocation,
            parkingType,
            duration,
            pickUpTime,
            paymentMethod,
            totalAmount,
            orderType,
            paymentIntentId,
            eventCode,
            isFreeService,
            serviceType,
            endCustomerName,
            endCustomerPhone,
        });

        // Enterprise (doorman) accounts are allowed to have multiple concurrent orders
        // because each order is for a different end-customer. Skip the active-order check for them.
        let repark = null;
        const customerDoc = await User.findById(customer).select('isDoorman phone handoffCodes');
        const isEnterpriseCustomer = !!customerDoc?.isDoorman;

        if (!isEnterpriseCustomer) {
            // A managed car whose keys the customer holds: Park my car hands
            // it back to us. Its open park doesn't block the new one, and
            // ends once the new one is saved (curbCustody.endForRepark).
            if ((orderType || 'parking') === 'parking') {
                try {
                    repark = await curbCustody.reparkCandidate(customer);
                } catch (err) {
                    console.error('createOrder: repark check failed:', err.message);
                }
            }
            // A booking scheduled well into the future (advance ASP move,
            // away-mode start) must not lock the customer out of parking
            // today — only orders that are live now, or starting within 6
            // hours, block a new one.
            const soonCutoff = new Date(Date.now() + 6 * 60 * 60 * 1000);
            const activeOrder = await Order.findOne({
                customer,
                paymentStatus: 'paid',
                $or: [
                    { status: { $in: ['accepted', 'in_progress', 'parked'] } },
                    { status: 'pending', pickUpTime: { $lte: soonCutoff } },
                ],
                ...(repark && repark.currentOrder ? { _id: { $ne: repark.currentOrder } } : {}),
            });

            if (activeOrder) {
                console.log('Customer already has an active order:', activeOrder._id);
                return res.status(400).json({
                    success: false,
                    message: 'Customer already has an active order. Please complete or cancel the existing order before creating a new one.',
                    existingOrderId: activeOrder._id,
                });
            }
        }

        // Nothing downstream survives a pickup that has already gone by.
        // scheduledDispatch stops looking 20 minutes after it, parkingAlerts
        // anchors the ending-soon push on `pickUpTime + duration`, and
        // autoCancelStaleOrders then cancels and refunds 30 minutes later over
        // a socket event alone — no push, no email. The customer paid, the car
        // takes the ticket, and nobody is told. Refuse it at the door instead.
        //
        // The line is the dispatch window's own late edge, so anything this
        // still accepts is something a valet can still be sent for. Away mode
        // is exempt: its start is the leave date and its own range check
        // already ran above.
        {
            const { DISPATCH_LATE_GRACE_MS } = require('../services/scheduledDispatch');
            const pickupMs = new Date(pickUpTime).getTime();
            if (
                !awayMode &&
                Number.isFinite(pickupMs) &&
                pickupMs < Date.now() - DISPATCH_LATE_GRACE_MS
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'That pickup time has already passed. Pick a later one.',
                });
            }
        }

        const subscription = req.subscription || null;
        let isEventValid = false;
        let validatedEvent = null;
        // What this move is worth at list price when a promo code paid for it.
        // Stamped on the order so the valet is paid for work the customer got free.
        let promoListPriceCents = 0;
        // Free service is decided here, never by the caller. This used to read
        // `isFreeService || false`, so a client could post `isFreeService: true`
        // and zero its own order — no event code, no subscription, no auth. A
        // valid event code below is the only thing that turns it on.
        let finalIsFreeService = false;
        let finalServiceType = serviceType || 'standard';

        // Validate event code if provided
        if (eventCode) {
            console.log('Validating event code:', eventCode);
            validatedEvent = await Event.findOne({ 
                code: eventCode.toUpperCase(),
                isActive: true 
            });

            if (validatedEvent && validatedEvent.isValid()) {
                // Some codes are issued to named people (e.g. an outage make-good)
                // rather than to a venue. When allowedPhones is set, only those
                // numbers may redeem it; an empty/absent list means unrestricted,
                // which is how every pre-existing event code keeps working.
                const allowed = validatedEvent.allowedPhones || [];
                if (allowed.length > 0) {
                    const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
                    const callerPhone = last10(customerDoc?.phone);
                    const permitted = allowed.some((p) => last10(p) === callerPhone && callerPhone.length === 10);
                    if (!permitted) {
                        console.log('Event code', validatedEvent.code, 'refused for phone', callerPhone || '(none)');
                        return res.status(400).json({
                            success: false,
                            message: 'This code is not valid for your account.',
                        });
                    }
                }

                finalServiceType = serviceType || validatedEvent.serviceType || 'standard';

                // A campaign code is scoped to what the campaign promised. Up
                // to now a valid code meant "this entire order is free", which
                // is safe for a code handed out at one venue and is not safe
                // for one pushed to every customer on the platform: the same
                // string would zero a 30-day away-mode hold or a plain park.
                if (validatedEvent.scope === 'asp') {
                    const isAspMove =
                        !awayMode &&
                        (orderType || 'parking') === 'parking' &&
                        !!aspMode;
                    if (!isAspMove) {
                        console.log('Event code', validatedEvent.code, 'refused — not a street-cleaning move');
                        return res.status(400).json({
                            success: false,
                            message:
                                'That code covers a street-cleaning move. Book a street-cleaning move to use it.',
                        });
                    }
                    // Car Watch is a paid add-on. Zeroing the order would hand
                    // it over free too — the same reason subscription coverage
                    // steps aside for it.
                    if (carWatch) {
                        console.log('Event code', validatedEvent.code, 'refused — Car Watch on the order');
                        return res.status(400).json({
                            success: false,
                            message: 'Turn off Car Watch to use this code.',
                        });
                    }
                }

                // "The first one is on me" has to mean the first. A booking the
                // customer cancelled does not burn it — they never got the move.
                // The retrieval leg carries the parent's code and is not a
                // second redemption.
                if (validatedEvent.oncePerCustomer) {
                    const alreadyRedeemed = await Order.exists({
                        customer,
                        eventCode: validatedEvent.code,
                        orderType: { $ne: 'retrieval' },
                        status: { $ne: 'cancelled' },
                    });
                    if (alreadyRedeemed) {
                        console.log('Event code', validatedEvent.code, 'already redeemed by', customer);
                        return res.status(400).json({
                            success: false,
                            message: "You've already used this code.",
                        });
                    }
                }

                // The promo gives away the customer's fee, not the valet's pay.
                if (validatedEvent.paysValet) {
                    promoListPriceCents = await subscriptionService.parkListPriceCents({
                        aspMode: !!aspMode,
                        serviceType: finalServiceType,
                    });
                }

                isEventValid = true;
                finalIsFreeService = true;
                console.log('Event code validated successfully:', validatedEvent.name);
            } else {
                console.log('Invalid or expired event code:', eventCode);
                return res.status(400).json({
                    success: false,
                    message: 'Invalid or expired event code',
                });
            }
        }

        // Determine final amount based on subscription coverage, event code,
        // or regular pricing.
        //
        // The price is computed here from the customer's choices. It used to be
        // `totalAmount || 0` — whatever the app posted went to Stripe verbatim,
        // so an unauthenticated caller could park for 50 cents, and the same
        // field feeds valetPayBaseCents, so an inflated one paid a valet 70% of
        // an invented number. The client's figure is now only checked against
        // ours, never charged.
        const quote = await orderPricing.priceOrderCents({
            orderType,
            serviceType: finalServiceType,
            aspMode,
            carWatch,
            duration,
            awayMode,
            awayService,
            awayDays,
            pickUpTime,
            awayEndTime,
        });

        let finalAmount = quote.amountCents;
        const quotedByClient = Number.isFinite(Number(totalAmount))
            ? Math.round(Number(totalAmount))
            : null;

        // A mismatch means the customer saw a different number than we are
        // about to charge. We charge ours, and say so loudly — a stale app
        // reading old prices and a tampered request look identical from here,
        // and both want a human.
        if (quotedByClient !== null && quotedByClient !== finalAmount) {
            console.warn('PRICE MISMATCH — charging server price', {
                customer,
                clientCents: quotedByClient,
                serverCents: finalAmount,
                basis: quote.basis,
                orderType: orderType || 'parking',
                serviceType: finalServiceType,
                aspMode: !!aspMode,
                carWatch: !!carWatch,
                duration,
            });
            notifyPriceMismatch({
                customer,
                clientCents: quotedByClient,
                serverCents: finalAmount,
                basis: quote.basis,
            });
        }

        let paymentStatus = 'pending';
        let coverage = { covered: false };

        // Subscription coverage applies to parking orders only (retrieval
        // legs are priced by createRetrievalOrder), never stacks on an event
        // code, and never covers an order carrying the Car Watch add-on —
        // zeroing the order would hand out the paid add-on too, so those
        // bookings charge normally and the free park stays available.
        // Away-mode input checks: the return moment is load-bearing (it
        // becomes asp_time, which drives the auto-return), so reject
        // nonsense before anything is saved.
        if (awayMode) {
            const start = new Date(pickUpTime).getTime();
            const end = new Date(awayEndTime || 0).getTime();
            if (!Number.isFinite(end) || end <= start + 2 * 60 * 60 * 1000) {
                return res.status(400).json({
                    success: false,
                    message: 'awayEndTime must be at least 2 hours after pickUpTime',
                });
            }
            if (end - start > 30 * 24 * 60 * 60 * 1000) {
                return res.status(400).json({
                    success: false,
                    message: 'Away mode is capped at 30 days',
                });
            }
            for (const d of awayDays || []) {
                if (
                    !d ||
                    !Number.isInteger(d.weekday) || d.weekday < 0 || d.weekday > 6 ||
                    !Number.isInteger(d.hour) || d.hour < 0 || d.hour > 23 ||
                    !Number.isInteger(d.minute) || d.minute < 0 || d.minute > 59
                ) {
                    return res.status(400).json({
                        success: false,
                        message: 'each away day needs weekday 0-6, hour 0-23, minute 0-59',
                    });
                }
            }
        }

        // One park at a time across a linked pair (services/accountLinks.js).
        // `subscription` is the household's plan, so it may be the partner's;
        // when some OTHER car is riding it right now — the partner's covered
        // park, or a car we are holding under it — this park is an ordinary
        // paid one: list price below, AND an end time and no custody (no
        // `indefinite`, so curbCustody.classify never manages it). Covering it
        // would be two cars on one plan, and holding it indefinitely would be
        // the same thing with a price on it. New parks only: a retrieval never
        // reaches this, and bringing a car back is what frees the plan. The
        // quote asks the same question (`partner_park_live`), so the price on
        // the button is the price charged. The holder's auto street-cleaning
        // moves are booked by services/subscriptionScheduler.js, not here, and
        // are never blocked by it.
        let planBusy = false;
        if (subscription && !awayMode && (orderType || 'parking') === 'parking') {
            // Asked about THIS park's time: when it starts, how long, and
            // whether the plan would hold it with no end (see the rule).
            planBusy = await accountLinks.householdCoveredParkLive(subscription, customer, {
                at: pickUpTime,
                durationMinutes: duration,
                indefinite: subscriptionService.parkIsIndefinite(subscription, {
                    lat: customerLocation && customerLocation.lat,
                    lng: customerLocation && customerLocation.lng,
                }),
            });
            if (planBusy) {
                coverage = { covered: false, reason: 'partner_park_live' };
                console.log('Subscription coverage decision:', coverage.reason);
            }
        }

        // Away orders are priced per-move/per-day and are never covered by a
        // subscription (the weekly-cap math is meaningless across a
        // multi-week hold).
        if (
            subscription &&
            !planBusy &&
            !finalIsFreeService &&
            !carWatch &&
            !awayMode &&
            (orderType || 'parking') === 'parking'
        ) {
            coverage = await subscriptionService.evaluateParkCoverage(subscription, {
                aspMode: !!aspMode,
                lat: customerLocation && customerLocation.lat,
                lng: customerLocation && customerLocation.lng,
                // Server-priced: the recorded per-use value must not come
                // from the client's totalAmount (it feeds the valet's pay and
                // the value indicator).
                listPriceCents: await subscriptionService.parkListPriceCents({
                    aspMode: !!aspMode,
                    serviceType: finalServiceType,
                }),
            },
            // Judged in the day and week the park actually happens. The free
            // park is once a DAY and the covered move once a WEEK, so a
            // booking made today for next Friday has to be measured against
            // next Friday's allowance — asking about today both refuses a
            // move the plan still owes and lets a second one through free.
            (() => {
                const at = new Date(pickUpTime);
                return Number.isFinite(at.getTime()) ? at : new Date();
            })());
            console.log('Subscription coverage decision:', coverage.reason);
        }

        // "Bring my car back" for a car the customer parked themselves: the
        // day's first is on the flat plans (Rishi, Nov 4 2026; the rule is
        // subscriptionService.evaluateRetrievalCoverage, which the quote asks
        // too). A park's own return leg (originalOrderId) is paid with the park
        // and never goes through createOrder.
        if (subscription && !finalIsFreeService && orderType === 'retrieval' && !req.body.originalOrderId) {
            coverage = await subscriptionService.evaluateRetrievalCoverage(
                subscription,
                {
                    lat: customerLocation && customerLocation.lat,
                    lng: customerLocation && customerLocation.lng,
                    // Server-priced, like a park's: never the client's totalAmount.
                    listPriceCents: (await require('../services/orderPricing').loadPricing().catch(() => null))?.retrievalCents || 500,
                },
                (() => {
                    const at = new Date(pickUpTime);
                    return Number.isFinite(at.getTime()) ? at : new Date();
                })()
            );
            console.log('Retrieval coverage decision:', coverage.reason);
        }

        // A park on the flat plans has no end time, whether or not the plan
        // paid for this particular one. Coverage is once a day; being looked
        // after is the whole month. Not while another car is riding the plan
        // (`planBusy` above): being looked after is the plan's, one car at a time.
        let indefinitePark = false;
        if (subscription && !planBusy && (orderType || 'parking') === 'parking' && !awayMode) {
            indefinitePark = subscriptionService.parkIsIndefinite(subscription, {
                lat: customerLocation && customerLocation.lat,
                lng: customerLocation && customerLocation.lng,
            });
        }

        console.log('Payment determination:', {
            covered: coverage.covered,
            finalIsFreeService,
            paymentIntentId,
            totalAmount,
        });

        // Away "moves" bookings with no schedule yet take a $1 deposit now
        // and the balance once the valet reads the sign and sets the days.
        // The deposit is what makes the later charge safe: it proves the
        // card works and — via createPaymentIntent's setup_future_usage —
        // saves it for the off-session balance. It counts toward the final
        // price, so one move is $15 total ($1 now, $14 then).
        // Server-enforced: whatever amount the client sent is discarded.
        const awayBillLater =
            awayMode &&
            awayService === 'moves' &&
            (!awayDays || awayDays.length === 0) &&
            !finalIsFreeService;

        if (awayBillLater) {
            finalAmount = AWAY_DEPOSIT_CENTS;
            paymentStatus = 'pending'; // the normal PaymentIntent flow charges it
            console.log('Away order with no schedule — $1 deposit now, balance when the valet sets it');
        } else if (coverage.covered || finalIsFreeService) {
            finalAmount = 0;
            paymentStatus = 'paid';
            console.log('Setting as paid due to subscription coverage or free service');
        } else if (paymentIntentId) {
            // Payment intent exists, mark as pending until confirmed
            paymentStatus = 'pending';
            console.log('Setting as pending due to payment intent');
        } else {
            // No payment info provided yet - keep the totalAmount if provided
            paymentStatus = 'pending';
            console.log('Setting as pending - no payment intent provided, amount:', finalAmount);
        }
        
        // The handoff code (3 digits; shown only when the customer has codes on)
        const otpCode = newHandoffCode();
        const otpCreatedAt = new Date();
        const otpExpiresAt = new Date(otpCreatedAt.getTime() + OTP_EXPIRY_ORDER_CREATION);

        // asp_time is "when the car comes back automatically": for a normal
        // street-cleaning move that's pickup + 1.5h; for away mode it's the
        // day the customer returns.
        const pickupTimeMs = new Date(pickUpTime).getTime();
        const aspTime = awayMode
            ? new Date(awayEndTime)
            : aspMode
            ? new Date(pickupTimeMs + 1.5 * 60 * 60 * 1000)
            : null;

        const orderData = {
            customer,
            customerLocation,
            ...(cleanPoint(carLocation) ? { carLocation: cleanPoint(carLocation) } : {}),
            ...(cleanPoint(keysLocation) ? { keysLocation: cleanPoint(keysLocation) } : {}),
            parkingType,
            duration,
            pickUpTime,
            paymentMethod: paymentMethod || 'card',
            totalAmount: finalAmount,
            status: 'pending',
            paymentStatus: paymentStatus,
            orderType: orderType || 'parking',
            // Never attach a PaymentIntent to a $0 order: cancel paths issue
            // full refunds against order.paymentIntentId without verifying it
            // ever charged for THIS order, so an attacker-supplied (or stray)
            // intent on a covered/free order becomes someone's refund.
            paymentIntentId:
                coverage.covered || finalIsFreeService
                    ? undefined
                    : paymentIntentId || undefined,
            eventCode: eventCode ? eventCode.toUpperCase() : undefined,
            isFreeService: finalIsFreeService,
            serviceType: finalServiceType,
            carWatch: !!carWatch,
            // Server-derived, like totalAmount: the client's carWatchAmount is
            // part of the same money record and was equally unchecked.
            carWatchAmount: quote.carWatchCents,
            // Away orders ride the aspMode machinery (sweep reminders +
            // auto-return at asp_time) whatever service was picked.
            aspMode: awayMode ? true : aspMode || false,
            asp_time: aspTime,
            ...(awayMode
                ? {
                      awayMode: true,
                      awayService: awayService === 'hold' ? 'hold' : 'moves',
                      awayDays: (awayDays || []).map(({ weekday, hour, minute }) => ({
                          weekday,
                          hour,
                          minute,
                      })),
                      // What the booking charge covers (the $1 deposit for
                      // bill-later, the full price otherwise). The reconciler
                      // credits it against the final price. Safe to stamp
                      // before the charge confirms: reconciliation only runs
                      // on orders that reached paymentStatus 'paid'.
                      awayPaidCents: finalAmount,
                      ...(awayBillLater
                          ? { awayBilling: { status: 'pending_schedule', at: new Date() } }
                          : {}),
                  }
                : {}),
            // No end time on the flat plans. Deliberately outside the coverage
            // stamp below: the second park of a day is paid for AND indefinite.
            ...(indefinitePark ? { indefinite: true } : {}),
            // Subscription coverage stamp: which plan paid, and what the
            // order would have cost per-use (the value indicator's usage side).
            ...(coverage.covered
                ? {
                      coveredBySubscription: subscription._id,
                      listPriceCents: coverage.listPriceCents || totalAmount || 0,
                  }
                : promoListPriceCents > 0
                ? { listPriceCents: promoListPriceCents }
                : {}),
            // Enterprise-only end-customer details (shown to valet instead of the enterprise's own name)
            ...(endCustomerName ? { endCustomerName } : {}),
            ...(endCustomerPhone ? { endCustomerPhone } : {}),
            // Vehicle info — license plate at minimum, captured at summon time
            // for Enterprise. Color/model/keyTagNumber may be filled in later
            // by the valet via the existing /addVehicleInfo endpoint.
            ...(vehicle && (vehicle.licensePlate || vehicle.color || vehicle.model)
                ? {
                      vehicle: {
                          ...(vehicle.licensePlate
                              ? { licensePlate: String(vehicle.licensePlate).trim().toUpperCase() }
                              : {}),
                          ...(vehicle.color ? { color: vehicle.color } : {}),
                          ...(vehicle.model ? { model: vehicle.model } : {}),
                          ...(vehicle.keyTagNumber
                              ? { keyTagNumber: vehicle.keyTagNumber }
                              : {}),
                      },
                  }
                : {}),
            handoffCode: !!(customerDoc && customerDoc.handoffCodes),
            otp: {
                code: otpCode,
                createdAt: otpCreatedAt,
                expiresAt: otpExpiresAt,
                verified: false,
                type: 'order_creation',
            },
        };
        // The car we've parked for them before, for the valet's form to open filled.
        if (!orderData.vehicle) {
            const suggested = await suggestedVehicleFor(customer);
            if (suggested) orderData.suggestedVehicle = suggested;
        }

        console.log('Order data to save:', orderData);
        
        // "Who should keep the keys?" (Nov 11 2026): on a per-use park the
        // customer can ask the valet to keep them for the parking time. Never on
        // a plan that holds the car (it keeps them anyway), a move or an away
        // hold. Custody opens when the valet parks it (curbCustody classify).
        if (
            req.body.keysStayWithValet === true &&
            (orderData.orderType || 'parking') === 'parking' &&
            !aspMode &&
            !awayMode &&
            !orderData.coveredBySubscription &&
            !orderData.indefinite
        ) {
            orderData.keysChoice = 'valet';
        }

        const order = new Order(orderData);
        // A move the customer's gift card balance covers is paid for from it
        // here, with no card payment. The app and the site skip the card
        // screen for any order that comes back paid.
        if (paymentStatus === 'pending' && !awayBillLater && !paymentIntentId && finalAmount > 0) {
            await giftBalance.payInFull(order);
        }
        try {
            await order.save();
        } catch (saveErr) {
            if (order.giftPaidCents) await giftBalance.refundUnsaved(order);
            throw saveErr;
        }
        
        console.log('Order saved successfully:', order._id);

        if (repark) {
            try {
                await curbCustody.endForRepark(customer);
            } catch (err) {
                console.error('createOrder: repark hand-back failed:', err.message);
            }
        }

        // Increment event usage if event code was used
        if (isEventValid && validatedEvent) {
            try {
                await validatedEvent.incrementUsage();
                console.log('Event usage incremented for:', validatedEvent.code);
            } catch (eventError) {
                console.error('Failed to increment event usage:', eventError);
                // Don't fail the order creation if event increment fails
            }
        }

        if (coverage.covered) {
            // Emit socket events and return response. The booker's room and,
            // when linked, their partner's — both home screens show this park.
            req.io.emit('newOrder', order);
            await emitToHousehold(req.io, customer, 'orderUpdated', order);

            return res.status(201).json({
                success: true,
                message: 'Order covered by subscription',
                coveredBySubscription: true,
                order,
            });
        }

        if (finalIsFreeService) {
            // Emit socket events and return response for free service (to the
            // booker's household, as above)
            req.io.emit('newOrder', order);
            await emitToHousehold(req.io, customer, 'orderUpdated', order);

            return res.status(201).json({
                success: true,
                message: 'Order created with event code discount',
                order,
            });
        }

        req.io.emit('newOrder', order);

        res.status(200).json({
            success: true,
            message: 'Order created successfully',
            order,
        });
    } catch (err) {
        console.error('Order creation error:', err);
        
        // Handle validation errors specifically
        if (err.name === 'ValidationError') {
            const validationErrors = Object.keys(err.errors).map(key => ({
                field: key,
                message: err.errors[key].message,
                value: err.errors[key].value
            }));
            console.error('Validation errors:', validationErrors);
            
            return res.status(400).json({
                success: false,
                message: 'Validation failed',
                errors: validationErrors,
            });
        }
        
        res.status(500).json({
            success: false,
            message: err.message || 'Failed to create order',
            error: err.name,
            stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
        });
    }
};

exports.getPendingOrders = async (req, res) => {
    try {
        // A booking made for later is a real, paid, pending order the moment
        // it is created, and this feed had no time filter at all — so a move
        // booked on Saturday for Thursday sat in every valet's list for five
        // days, indistinguishable from a job waiting right now. A valet who
        // accepted it then held it, and the customer's real dispatch window
        // came and went with the order already assigned to someone who had
        // moved on.
        //
        // The feed now ends where dispatch begins: a job appears exactly when
        // services/scheduledDispatch.js is about to push it out, and not
        // before. Orders with no pickUpTime are kept — the field is required
        // now, but nothing guarantees it on older documents, and a job with no
        // stated time is a job for now.
        const { DISPATCH_LEAD_MS } = require('../services/scheduledDispatch');
        const dispatchHorizon = new Date(Date.now() + DISPATCH_LEAD_MS);

        // Ops can pull one booking forward into the feed ahead of its window —
        // a valet who wants to take a later job now, while he is between two
        // others. Named by id in DISPATCH_EARLY_ORDER_IDS (comma-separated)
        // rather than by a flag on the order, so the booking itself is never
        // edited, nothing about its time changes, and the release is undone by
        // clearing the variable. Still pending-and-paid only: this widens the
        // window, it does not open the feed to anything the gate above keeps
        // out for other reasons.
        const earlyIds = (process.env.DISPATCH_EARLY_ORDER_IDS || '')
            .split(',')
            .map((s) => s.trim())
            .filter((s) => /^[a-f0-9]{24}$/i.test(s));

        // An alwaysNotify valet (ops) sees the rest of today too: a booking
        // for later today is in his list from the moment it's made (Nov 14
        // 2026). Everyone else keeps the dispatch window above.
        let horizon = dispatchHorizon;
        if (req.callerUserId) {
            const me = await User.findById(req.callerUserId).select('alwaysNotify').lean();
            if (me && me.alwaysNotify) {
                const { endOfNyToday } = require('../services/opsAlert');
                horizon = new Date(Math.max(dispatchHorizon.getTime(), endOfNyToday().getTime()));
            }
        }

        const orders = await Order.find({
            status: 'pending',
            paymentStatus: 'paid',
            $or: [
                { pickUpTime: { $lte: horizon } },
                { pickUpTime: { $exists: false } },
                { pickUpTime: null },
                ...(earlyIds.length ? [{ _id: { $in: earlyIds } }] : []),
            ],
        });

        res.status(200).json({
            success: true,
            message: 'Orders fetched successfully',
            // The feed is pre-accept and open to anyone, which is two reasons
            // the code has no business on it. A valet reads the number out at
            // the curb on a job he is already carrying, and by then the
            // document he is reading came from `acceptOrder` or
            // `hasActiveOrder` (context/OrderContext.js:494 and :344), never
            // from here — nothing shipped has ever taken a code off this list.
            orders: orders.map(withoutOtpCode),
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch orders',
        });
    }
};

exports.acceptOrder = async (req, res) => {
    const { orderId, valetId, valetLocation, conversationId } = req.body;

    try {
        // Check if valet is deleted
        const valet = await User.findById(valetId);
        if (!valet) {
            return res.status(404).json({
                success: false,
                message: 'Valet not found',
            });
        }
        if (valet.isDeleted) {
            return res.status(403).json({
                success: false,
                message: 'This valet account has been deleted and cannot accept orders.',
            });
        }
        // Onboarding gate (v1.2.0): only valets who have passed Certn AND
        // have their DL on file AND been authorized by an admin can accept
        // jobs. NOTE: requires the v1.2.0 migration script to have run so
        // existing pre-v1.2.0 valets are stamped as 'active' before deploy.
        if (valet.valetOnboardingStatus && valet.valetOnboardingStatus !== 'active') {
            return res.status(403).json({
                success: false,
                message: 'Valet has not completed onboarding and cannot accept orders.',
                onboardingStatus: valet.valetOnboardingStatus,
            });
        }

        // Concurrency cap. A valet holding other live jobs is fine — that's the
        // point — but past the cap they're told to close one out first. The
        // accepted order itself is excluded so a retry after a flaky response
        // can't count the same job twice.
        const maxActive = valetMaxActiveOrders();
        if (maxActive > 0) {
            const openJobs = await Order.countDocuments({
                ...valetActiveOrderQuery(valetId),
                _id: { $ne: orderId },
            });

            if (openJobs >= maxActive) {
                return res.status(409).json({
                    success: false,
                    code: 'VALET_AT_CAPACITY',
                    message: `You already have ${openJobs} jobs open. Finish one before taking another.`,
                    openJobs,
                    maxActiveOrders: maxActive,
                });
            }
        }

        const acceptedAt = new Date();

        // Get order to calculate pickup distance
        const existingOrder = await Order.findById(orderId);
        if (!existingOrder) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        // Calculate pickup distance (Haversine formula for accurate distance in meters)
        let pickupDistance = null;
        if (valetLocation && valetLocation.lat && valetLocation.lng && 
            existingOrder.customerLocation && existingOrder.customerLocation.lat && existingOrder.customerLocation.lng) {
            
            const R = 6371e3; // Earth's radius in meters
            const φ1 = valetLocation.lat * Math.PI / 180;
            const φ2 = existingOrder.customerLocation.lat * Math.PI / 180;
            const Δφ = (existingOrder.customerLocation.lat - valetLocation.lat) * Math.PI / 180;
            const Δλ = (existingOrder.customerLocation.lng - valetLocation.lng) * Math.PI / 180;

            const a = Math.sin(Δφ/2) * Math.sin(Δφ/2) +
                      Math.cos(φ1) * Math.cos(φ2) *
                      Math.sin(Δλ/2) * Math.sin(Δλ/2);
            const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

            pickupDistance = Math.round(R * c); // Distance in meters
        }

        const order = await Order.findOneAndUpdate(
            {
                _id: orderId,
                status: 'pending',
                $or: [{ valet: { $exists: false } }, { valet: null }],
            },
            {
                $set: {
                    status: 'accepted',
                    valet: valetId,
                    valetLocation: valetLocation,
                    conversationId: conversationId,
                    acceptanceLocation: valetLocation,
                    pickupDistance: pickupDistance,
                    acceptedAt: acceptedAt,
                    'notifiedValets.$[elem].accepted': true,
                    'notifiedValets.$[elem].acceptedAt': acceptedAt,
                },
            },
            { 
                new: true,
                arrayFilters: [{ 'elem.valet': valetId }]
            }
        );

        if (!order) {
            const existingOrder = await Order.findById(orderId).select(
                'status valet customer'
            );

            if (!existingOrder) {
                return res.status(404).json({
                    success: false,
                    message: 'Order not found',
                });
            }

            // Be specific about why the order can't be accepted
            const statusMessage =
                existingOrder.status === 'cancelled'
                    ? 'This request has been cancelled by the customer'
                    : 'This request is no longer available';

            return res.status(409).json({
                success: false,
                message: statusMessage,
                order: existingOrder,
            });
        }

        // Check if this order has a linked order (retrieval order linked to parking order)
        if (order.linkedOrderId) {
            const linkedOrder = await Order.findById(order.linkedOrderId).select('valet');
            
            if (linkedOrder && linkedOrder.valet) {
                const linkedOrderValet = linkedOrder.valet.toString();
                const acceptingValet = valetId.toString();
                
                // If the valets are different, notify the original valet to hand over keys
                if (linkedOrderValet !== acceptingValet) {
                    const notificationMessage = `The car you parked has been assigned to another valet. Please hand over the keys to them.`;
                    
                    req.io.to(linkedOrderValet).emit('keyHandoverNotification', {
                        orderId: order._id,
                        linkedOrderId: order.linkedOrderId,
                        message: notificationMessage,
                        newValetId: acceptingValet,
                        type: 'KEY_HANDOVER_REQUEST',
                    });
                    
                    console.log(`Key handover notification sent to valet ${linkedOrderValet} for order ${order._id}`);
                }
            }
        }

        // Removed 2026-08-06: this broadcast went to EVERY connected socket,
        // including browsers. The room-targeted emits directly below deliver the
        // same payload to the only two parties that act on it, and the clients
        // ignore updates for orders that are not their own. Keeping it meant
        // handing every listener the full order document.
        await emitToHousehold(req.io, order.customer, 'orderUpdated', order);
        req.io.to(valetId).emit('orderUpdated', order);

        res.status(200).json({
            success: true,
            message: 'Order accepted successfully',
            order,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to accept order',
        });
    }
};

/**
 * "Is the caller the linked partner of whoever booked this order?" — the one
 * question every widened ownership gate below asks. `userId` comes straight
 * off an unauthenticated body on those routes, so anything that is not a real
 * id answers no (the gate's own 403) instead of throwing a CastError into a 500.
 */
const isPartnerOfBooker = async (callerId, bookerId) => {
    try {
        if (!require('mongoose').isValidObjectId(String(callerId || ''))) return false;
        return await accountLinks.isLinkedPair(callerId, bookerId);
    } catch (err) {
        console.error('isPartnerOfBooker failed:', err.message);
        return false;
    }
};

/**
 * Mark the orders in a customer's read that somebody else booked.
 *
 * A linked pair (services/accountLinks.js) see each other's parks, so the two
 * customer reads below answer with the partner's orders too. Each of those
 * carries `bookedBy` — the partner summary, and nothing more of them — which
 * is how both clients know to print "[First name]'s park" under it and whose
 * card it is on. The caller's own orders carry no `bookedBy` and go out
 * exactly as they always have.
 *
 * Only the partner's documents are flattened — through `orderForPartner`,
 * which reads them with `toJSON()` so the old-dialect status translation
 * shipped builds depend on still runs, and drops the one field about the
 * booker's card (`paymentDetails.clientSecret`) that nobody else should hold.
 */
const markBookedBy = async (orders, userId, partnerId) => {
    const own = String(userId);
    const bookerOf = (o) => String((o.customer && o.customer._id) || o.customer);
    if (!partnerId || !orders.some((o) => bookerOf(o) !== own)) return orders;

    const partner = await User.findById(partnerId).select(accountLinks.SUMMARY_FIELDS).lean();
    const bookedBy = accountLinks.partnerSummary(partner);
    if (!bookedBy) return orders;

    return orders.map((o) => {
        if (bookerOf(o) === own) return o;
        return { ...accountLinks.orderForPartner(o), bookedBy };
    });
};

exports.hasActiveOrder = async (req, res) => {
    const { userId, isValet } = req.query;

    try {
        // Valet's "active" set is `valetActiveOrderQuery` — see the comment on
        // it. A valet can hold several of these at once.
        const valetSide = isValet === 'true';

        // Valets get the whole set; customers are still held to one order at a
        // time by `createOrder`, so that side keeps its single-document read.
        //
        // `activeOrder` stays on the payload and is the oldest of the set:
        // builds already on phones only ever expected one order here, and
        // oldest-first means the job they see doesn't jump the moment a newer
        // one is accepted.
        // A running job comes before a car that is only parked: on the
        // $250/$300 plans the park stays 'parked' for as long as the valet
        // holds the keys, and a key delivery or a return booked meanwhile is
        // the job the user is watching.
        //
        // A linked customer's household is two accounts, each held to one
        // order at a time, so their side is up to two reads of the SAME
        // `customerActiveOrderQuery` (the helper itself is not widened: the
        // one-order rule and the doorman link share it). Own first, so a
        // shipped build that shows one ticket shows the caller's own.
        // Unlinked, this is exactly the read it always was.
        let activeOrders;
        if (valetSide) {
            activeOrders = await Order.find(valetActiveOrderQuery(userId)).sort({ acceptedAt: 1, createdAt: 1 });
        } else {
            const household = await accountLinks.householdIds(userId);
            const found = [];
            for (const id of household) {
                const q = customerActiveOrderQuery(id);
                const order =
                    (await Order.findOne({ ...q, status: { $in: ['pending', 'accepted', 'in_progress'] } }).sort({ createdAt: -1 })) ||
                    (await Order.findOne(q));
                if (order) found.push(order);
            }
            activeOrders = await markBookedBy(found, userId, household[1] || null);
        }

        res.status(200).json({
            success: true,
            hasActiveOrder: activeOrders.length > 0,
            activeOrder: activeOrders[0] || null,
            activeOrders,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to check active order status',
        });
    }
};

/**
 * Where the valet on this job is right now.
 *
 * Unauthenticated, and it writes a field the customer's live map and ETA are
 * drawn from — so today a stranger with an order id (they are handed out by
 * `getPendingOrders`) can move somebody's valet across a customer's screen.
 *
 * NOT enforced yet, deliberately. The build in every valet's pocket is 2.2.0,
 * and context/LocationContext.js there posts `{ orderId, valetLocation }` and
 * nothing else — no valet id, no token, nothing this endpoint could check a
 * caller against. Rejecting unidentified writes would blind the customer's map
 * on every live job until the fleet updates, which is a worse failure than the
 * one it fixes.
 *
 * So: accept the write, and log the one case that is already evidence of
 * something — a caller that names a valet who is not the one on the order. A
 * caller naming nobody is the entire shipped fleet, thirty seconds apart, and
 * logging that would be noise rather than a signal. When a build that sends
 * `valetId` is out, the missing case becomes the interesting one and this
 * becomes a 403.
 *
 * The doorman link no longer depends on this field at all — `handoffWindow` in
 * controllers/shareController.js used to gate its keypad on it and does not
 * any more, precisely because it is forgeable.
 */
exports.updateValetLocation = async (req, res) => {
    const { orderId, valetLocation, valetId } = req.body;

    try {
        const order = await Order.findByIdAndUpdate(
            orderId,
            { valetLocation },
            { new: true }
        );

        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        if (valetId && String(valetId) !== String(order.valet || '')) {
            console.warn(
                'Valet location written by a caller who is not the assigned valet — order',
                String(order._id),
                '- claimed:',
                String(valetId),
                '- assigned:',
                String(order.valet || 'none')
            );
        }

        // Emit to both customer and valet rooms. The customer's goes to their
        // linked partner too: this is the dot on the map that says the valet
        // is coming, and either of them may be the one waiting at the curb.
        // The hottest emit in the file (every live job, every ~30 s), so it
        // costs one indexed AccountLink read a ping — fanned out on purpose.
        if (order.customer) {
            await emitToHousehold(req.io, order.customer, 'orderUpdated', {
                type: 'LOCATION_UPDATE',
                order,
            });
        }
        if (order.valet) {
            req.io.to(order.valet.toString()).emit('orderUpdated', {
                type: 'LOCATION_UPDATE',
                order,
            });

            // Remind the valet's app where the car is parked.
            //
            // The app holds the parked spot in session state only, so after a
            // cold start it doesn't know the job it is carrying is already
            // parked — and the control for recording a move is drawn off that
            // state. On an away / street-cleaning job the move happens hours or
            // days after the park, long after the app was last killed, which
            // left the valet with no way to say where the car went. Riding
            // along with the location ping the app already sends puts the spot
            // back within a couple of seconds, on the build already installed.
            if (order.status === 'parked' && order.parkingLocation) {
                req.io.to(order.valet.toString()).emit('orderUpdated', {
                    type: 'PARKING_LOCATION_UPDATE',
                    order,
                });
            }
        }

        // The echo is the leak, not the sockets. This endpoint takes an order
        // id and nothing else, so anybody who read one off `getPendingOrders`
        // could post it here and be handed the whole document back, live code
        // included. Nothing reads the echo: LocationContext.js:148 checks
        // `success` and drops the body.
        //
        // The socket payloads above are left whole on purpose. The valet's app
        // folds a LOCATION_UPDATE into the job it names with a shallow spread
        // (context/OrderContext.js `mergeOrderUpdate`), so an `otp` object
        // arriving without its code would overwrite the good one and leave the
        // valet with no number to read out — every thirty seconds, on every
        // live job.
        res.status(200).json({
            success: true,
            message: 'Valet location updated successfully',
            order: withoutOtpCode(order),
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to update valet location',
        });
    }
};

exports.updateOrder = async (req, res) => {
    const { orderId, updates, otp } = req.body;

    try {
        // "The valet closed this park out."
        //
        // Two spellings reach us. Clients on the shipped build say it by
        // sending the retired 'parked-with-keys' (the schema setter folds the
        // value itself down to 'parked', which would otherwise lose the fact
        // that the swipe happened). Newer clients say it outright with
        // `parkClosed`. Either way it stamps the same field, which is what
        // takes the job off the valet's screen.
        if (updates && (updates.status === 'parked-with-keys' || updates.parkClosed)) {
            updates.status = 'parked';
            updates.parkClosedAt = new Date();
            delete updates.parkClosed;
        }

        // Drop anything the client is not allowed to name, and say so rather
        // than silently ignoring it — a caller sending `totalAmount` is either
        // an attacker or a bug, and both want to know it did not take.
        if (updates && typeof updates === 'object') {
            const refused = Object.keys(updates).filter(
                (k) => !CLIENT_WRITABLE_ORDER_FIELDS.has(k)
            );
            if (refused.length) {
                for (const k of refused) delete updates[k];
                console.warn(
                    'updateOrder: refused client-supplied fields:',
                    refused.join(', '),
                    'order:',
                    orderId
                );
            }
            // The car the user named from their live trip: the three strings,
            // cleaned, with a plate, or nothing.
            if (updates.suggestedVehicle !== undefined) {
                const v = normalizeVehicle(updates.suggestedVehicle);
                if (v && v.licensePlate) updates.suggestedVehicle = v;
                else delete updates.suggestedVehicle;
            }
        }

        // A body without an `updates` object used to throw here and come back
        // as a 500. Say what's wrong instead.
        if (!updates || typeof updates !== 'object') {
            return res.status(400).json({
                success: false,
                message: 'updates object is required',
            });
        }

        // The same swipe, said the way every shipped build actually says it.
        //
        // Neither spelling above is on a phone. "Swipe to End Order" sends a
        // bare `{ status: 'parked' }` (hooks/useValetOrder.js), so no Park &
        // Retrieve park has been stamped closed by a client since the collapse
        // to one parked state — leaving the customer with no "bring my car
        // back" button, no cancel-for-refund, and a 400 on their next booking
        // until someone edited Mongo by hand.
        //
        // `status` alone cannot be the discriminator: the FIRST save of the
        // parking spot sends `{ status: 'parked' }` too, while the valet is
        // still walking the keys back. What separates them is that by the time
        // the swipe arrives the key handoff is already stamped. So read the
        // STORED document rather than `updates`, and match the exact shape
        // scripts/backfill-park-closed-at.js repairs after the fact — park,
        // park-and-hold, not already closed, handoff done. Enterprise
        // dispatches (`endCustomerName`) close out on their own path and are
        // deliberately left on it, same carve-out `valetActiveOrderQuery`
        // makes.
        // A managed park where the keys STAY with the valet has no key-return
        // handoff to wait for, so the shape-match below — which requires
        // `otpVerifiedTimes.returnKey` — would never fire and the job would sit
        // on the valet's screen forever. The swipe is the whole close-out here.
        if (updates.status === 'parked' && !updates.parkClosedAt) {
            try {
                const held = await Order.findById(orderId)
                    .select('customer orderType serviceType parkClosedAt endCustomerName')
                    .lean();
                // Deliberately NOT gated on serviceType. Custody arms on any
                // covered park — `classify` never looks at it — so a managed
                // customer who picks "Just park" has their keys taken exactly
                // the same way. Requiring park-and-hold here meant that park
                // never stamped `parkClosedAt`, never left the valet's screen,
                // and left the customer looking at a ticket whose only action
                // was a handoff nobody was walking to, with no way to ask for
                // the car back. Holding the keys is the whole test.
                const keysStay =
                    held &&
                    held.orderType === 'parking' &&
                    !held.parkClosedAt &&
                    !held.endCustomerName &&
                    (await curbCustody.weHoldTheKeys(held.customer));
                if (keysStay) updates.parkClosedAt = new Date();
            } catch (keyErr) {
                console.error('updateOrder: key-custody close-out check failed:', keyErr.message);
            }
        }

        if (updates.status === 'parked' && !updates.parkClosedAt) {
            const closingOut = await Order.exists({
                _id: orderId,
                status: 'parked',
                orderType: 'parking',
                serviceType: 'park-and-hold',
                parkClosedAt: { $exists: false },
                'otpVerifiedTimes.returnKey': { $exists: true },
                $or: [
                    { endCustomerName: { $exists: false } },
                    { endCustomerName: '' },
                    { endCustomerName: null },
                ],
            });
            if (closingOut) updates.parkClosedAt = new Date();
        }

        // The swipe that closes a street-cleaning move out ends it: the keys
        // came back on this order (the app gates the swipe on that handoff)
        // and the car is on the street. See isPlainSweepMove.
        if (updates.status === 'parked' && updates.parkClosedAt) {
            const move = await Order.findById(orderId)
                .select('customer status orderType aspMode awayMode')
                .lean();
            if (
                isPlainSweepMove(move) &&
                move.status === 'parked' &&
                !(await custodyFollowsMove(move))
            ) {
                updates.status = 'completed';
            }
        }

        // Check if vehicle info is required for parking/completion operations
        const requiresVehicle = ['parked', 'completed'].includes(updates.status);
        
        if (requiresVehicle) {
            const existingOrder = await Order.findById(orderId);
            if (!existingOrder) {
                return res.status(404).json({
                    success: false,
                    message: 'Order not found',
                });
            }
            
            // Skip vehicle requirement check for retrieval orders
            if (existingOrder.orderType !== 'retrieval') {
                // Check if vehicle info exists and is complete
                const hasVehicleInfo = existingOrder.vehicle && 
                    existingOrder.vehicle.color && 
                    existingOrder.vehicle.model && 
                    existingOrder.vehicle.licensePlate;
                    
                if (!hasVehicleInfo) {
                    return res.status(400).json({
                        success: false,
                        message: 'Vehicle information is required before parking or completing an order',
                        requiresVehicle: true,
                    });
                }
            }

            // If completing order, check OTP verification
            if (updates.status === 'completed-old') {
                const otpData = existingOrder.otp;
                
                // If OTP is not verified, require OTP in request
                if (!otpData || !otpData.verified) {
                    if (!otp) {
                        return res.status(400).json({
                            success: false,
                            message: 'The handoff code is needed to finish this job. Check it first.',
                        });
                    }

                    if (!otpData || !otpData.code) {
                        return res.status(400).json({
                            success: false,
                            message: 'No handoff code on this job yet. Save the parking spot first.',
                        });
                    }

                    // Check if OTP is expired - regenerate if needed
                    if (new Date() > otpData.expiresAt) {
                        // Regenerate OTP
                        const newOtpCode = newHandoffCode();
                        const newOtpCreatedAt = new Date();
                        const newOtpExpiresAt = new Date(newOtpCreatedAt.getTime() + OTP_EXPIRY_ORDER_CREATION);
                        
                        await Order.findByIdAndUpdate(orderId, {
                            'otp.code': newOtpCode,
                            'otp.createdAt': newOtpCreatedAt,
                            'otp.expiresAt': newOtpExpiresAt,
                            'otp.verified': false,
                        });
                        
                        return res.status(400).json({
                            success: false,
                            message: 'That handoff code expired. A new one has been sent.',
                            otpRegenerated: true,
                        });
                    }

                    // Verify OTP code. Trimmed: a code read out loud and typed
                    // back in arrives with whatever the keypad left on it.
                    if (otpData.code !== String(otp).trim()) {
                        return res.status(400).json({
                            success: false,
                            message: "That handoff code didn't match. Try again.",
                        });
                    }

                    // Mark OTP as verified
                    updates.otp = {
                        ...otpData,
                        verified: true,
                    };
                }
            }
        }
        
        // If updates include review, allow updating the review field
        const updateObj = { ...updates };
        if (updates.review) {
            updateObj.review = updates.review;
        }

        // If parking location is being updated, generate the return-key OTP.
        //
        // A parked car can be moved again — street cleaning on an away job, a
        // garage that shut, a spot that turned out to be a hydrant — and each
        // move comes back through here. Only the FIRST park is a park: a move
        // must not mint a new code (the customer is already holding one), must
        // not flip a verified handoff back to unverified, and must not restamp
        // `parkedAt`, which the admin metrics read as "accepted → parked".
        if (updates.parkingLocation) {
            const existingOrder = await Order.findById(orderId);
            const existingOtp = existingOrder && existingOrder.otp;
            const hasLiveReturnKeyOtp =
                existingOtp &&
                existingOtp.code &&
                existingOtp.type === 'return_key' &&
                (existingOtp.verified ||
                    (existingOtp.expiresAt && new Date(existingOtp.expiresAt) > new Date()));

            if (!hasLiveReturnKeyOtp) {
                // Generate a new handoff code (services/handoffCode: 2 digits)
                const otpCode = newHandoffCode();
                const otpCreatedAt = new Date();
                const otpExpiresAt = new Date(otpCreatedAt.getTime() + OTP_EXPIRY_PARKING_LOCATION);

                updateObj.otp = {
                    code: otpCode,
                    createdAt: otpCreatedAt,
                    expiresAt: otpExpiresAt,
                    verified: false,
                    type: 'return_key',
                };
            }

            // Store parkedAt timestamp the first time the car is parked.
            if (!existingOrder || !existingOrder.parkedAt) {
                updateObj.parkedAt = new Date();
            }
        }

        const order = await Order.findByIdAndUpdate(orderId, updateObj, {
            new: true,
        }).populate('customer', 'firstName lastName email phone')
          .populate('valet', 'firstName lastName email phone');

        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        // A car parked under one of the flat plans ($250 fixed garage, $300
        // valet anywhere) is one we manage on the street until the customer
        // takes it back: we read the sign where the valet put it and move it
        // before that block's sweep, over and over. This is the hook that
        // records where it is — on the first park AND on every move, because
        // after a move the old block's rules describe somewhere the car is not.
        //
        // Fire-and-forget by design: bookkeeping must never be able to fail a
        // valet's park. services/curbCustody.js reconcile() is the safety net
        // for anything this swallows.
        //
        // Awaited rather than fired and forgotten: armSafely cannot throw (it
        // catches for itself), and responding "parked" before the row exists
        // leaves a window where a restart loses the only record that we are
        // holding this car. Two queries is a fair price for that.
        if (updates.parkingLocation) {
            await curbCustody.armSafely({ order });
        }

        // If completing a retrieval order, update the linked parking order
        // AND credit the parking valet for their share. The credit hook
        // below only fires for the order that was directly updated; the
        // linked parking is updated via a separate findByIdAndUpdate so we
        // have to run the credit logic explicitly here.
        // A completed retrieval is the moment a managed car stops being managed
        // — but only if it is a REAL retrieval.
        //
        // A street-cleaning move's return leg looks identical at this line: same
        // orderType, same 'completed', same linkedOrderId, and completing it
        // drives its parent to 'completed' too. The difference is that the
        // customer is not taking the car anywhere. It comes off the swept block
        // and goes straight back onto the street, which is the whole product.
        // Closing custody here would end management after exactly one sweep and
        // abandon the car on whatever block that sweep left it on — the failure
        // this feature exists to prevent.
        //
        // runAspSweep mints those legs with `aspMode` and an `aspreturn:` key,
        // so that is the discriminator.
        // A key delivery ending is the keys changing hands, and nothing else.
        // The car is still parked on its block and still ours to move before the
        // sweep, so custody stays OPEN — closing it here would abandon a car we
        // are still being paid to manage.
        if (order.keyDeliveryOnly && updates.status === 'completed') {
            try {
                const custody = await curbCustody.openFor(
                    order.customer._id || order.customer
                );
                if (custody) {
                    await curbCustody.giveKeysBack({ custody, order, verifiedVia: 'return_key' });
                    // A per-use hold (Nov 11 2026) ends with its keys: the park
                    // goes on as any per-use park does, keys with the customer.
                    if (custody.tier === 'per_use') {
                        await curbCustody.close({ custody, reason: 'keys_returned' });
                    }
                }
            } catch (keyErr) {
                console.error('updateOrder: giveKeysBack failed:', keyErr.message);
            }
        }

        if (order.orderType === 'retrieval' && updates.status === 'completed' && !order.keyDeliveryOnly) {
            const isSweepReturn =
                order.aspMode ||
                String(order.autoBookKey || '').startsWith('aspreturn:');
            if (isSweepReturn) {
                await curbCustody.armSafely({ order });
                // The move borrowed the customer's keys. This handoff — the one
                // they just read a code out for — is where they get them back.
                try {
                    const parent = order.linkedOrderId
                        ? await Order.findById(order.linkedOrderId).select('keysBorrowed').lean()
                        : null;
                    if (order.keysBorrowed || (parent && parent.keysBorrowed)) {
                        const custody = await curbCustody.openFor(
                            order.customer._id || order.customer
                        );
                        if (custody) {
                            await curbCustody.giveKeysBack({
                                custody,
                                order,
                                verifiedVia: 'sweep_return',
                            });
                        }
                    }
                } catch (keyErr) {
                    console.error('updateOrder: borrowed-key return failed:', keyErr.message);
                }
            } else {
                await curbCustody.closeSafely({
                    orderId: order.linkedOrderId || order._id,
                    reason: 'retrieved',
                });
                if (order.customer) {
                    await curbCustody.closeSafely({
                        customerId: order.customer._id || order.customer,
                        reason: 'retrieved',
                    });
                }
            }
        }

        // `keyDeliveryOnly` is excluded here for the reason it exists: it is a
        // retrieval in shape only. Completing one must NOT complete the park it
        // is linked to — the car never moved, and marking that park finished
        // would erase the only record that we are holding a car on a block we
        // have to sweep-move.
        if (
            order.orderType === 'retrieval' &&
            updates.status === 'completed' &&
            order.linkedOrderId &&
            !order.keyDeliveryOnly
        ) {
            try {
                const linkedParking = await Order.findById(order.linkedOrderId);
                if (
                    linkedParking &&
                    !linkedParking.creditedValet &&
                    linkedParking.valet &&
                    valetPayBaseCents(linkedParking) > 0
                ) {
                    const VALET_CUT = 0.7;
                    const parkingValetId =
                        typeof linkedParking.valet === 'object'
                            ? linkedParking.valet._id
                            : linkedParking.valet;
                    // Park-and-retrieve: parking is $10 of the $13 total.
                    // The other $3 is for retrieval (credited separately
                    // when the retrieval order's own credit hook fires).
                    const linkedPayBase = valetPayBaseCents(linkedParking);
                    const parkingPortion =
                        linkedParking.serviceType === 'park-and-hold'
                            ? Math.max(0, linkedPayBase - 300)
                            : linkedPayBase;
                    const valetCutCents = Math.floor(parkingPortion * VALET_CUT);
                    await User.findByIdAndUpdate(parkingValetId, {
                        $inc: {
                            currentBalance: valetCutCents,
                            totalEarnings: valetCutCents,
                        },
                    });
                    await Order.findByIdAndUpdate(linkedParking._id, {
                        status: 'completed',
                        creditedValet: true,
                    });
                    console.log(
                        'Credited linked parking valet',
                        parkingValetId.toString(),
                        'with',
                        valetCutCents,
                        'cents (parking portion of park-and-retrieve)'
                    );
                } else {
                    await Order.findByIdAndUpdate(order.linkedOrderId, {
                        status: 'completed',
                    });
                }
            } catch (linkedErr) {
                console.error(
                    'Failed to credit linked parking valet on retrieval completion:',
                    linkedErr.message
                );
                // Best-effort: still mark the parking as completed
                try {
                    await Order.findByIdAndUpdate(order.linkedOrderId, {
                        status: 'completed',
                    });
                } catch {}
            }
            console.log('Updated original order status to completed:', order.linkedOrderId);
        }

        // Park-and-hold special case: credit the parking valet IMMEDIATELY
        // when their leg is done (status becomes 'parked'), not later when
        // retrieval completes. Reasons:
        //   - Customer might wait days before requesting retrieval; the valet
        //     would otherwise sit with no visible earnings for the parking they
        //     already did.
        //   - Different valet might do the retrieval. The original parking
        //     valet's credit shouldn't depend on what the retrieval valet does.
        //
        // Sets creditedValet=true so the retrieval-complete linked-credit hook
        // (above) skips this order. Retrieval valet gets their $3 portion
        // separately when their own retrieval order hits 'completed' (below).
        const PARK_AND_HOLD_RETRIEVAL_CENTS = 300;
        if (
            !order.creditedValet &&
            order.valet &&
            valetPayBaseCents(order) > 0 &&
            order.serviceType === 'park-and-hold' &&
            order.orderType === 'parking' &&
            ['parked'].includes(updates.status)
        ) {
            const VALET_CUT = 0.7;
            const parkingPortion = Math.max(
                0,
                valetPayBaseCents(order) - PARK_AND_HOLD_RETRIEVAL_CENTS
            );
            const valetCutCents = Math.floor(parkingPortion * VALET_CUT);
            const valetId =
                typeof order.valet === 'object' ? order.valet._id : order.valet;
            try {
                await User.findByIdAndUpdate(valetId, {
                    $inc: {
                        currentBalance: valetCutCents,
                        totalEarnings: valetCutCents,
                    },
                });
                await Order.findByIdAndUpdate(order._id, { creditedValet: true });
                console.log(
                    'Credited park-and-hold parking valet on park-complete:',
                    valetId.toString(),
                    'with',
                    valetCutCents,
                    'cents (parking portion)'
                );
            } catch (err) {
                console.error(
                    'Failed to credit park-and-hold parking valet on park-complete:',
                    err.message
                );
            }
        }

        // If the order has a `creditedValet` flag already, skip — already paid.
        // Otherwise, if status just became 'completed' and there's a valet,
        // credit valet's currentBalance + totalEarnings.
        //
        // Revenue split: 70% to the valet, 30% to Valet Network. Math.floor avoids
        // fractional cents (any rounding fragment goes to the platform).
        // Adjust `VALET_CUT` if the split changes — keep it on this single line.
        if (
            updates.status === 'completed' &&
            !order.creditedValet &&
            order.valet &&
            valetPayBaseCents(order) > 0
        ) {
            const VALET_CUT = 0.7;
            const valetId =
                typeof order.valet === 'object'
                    ? order.valet._id
                    : order.valet;
            const valetCutCents = Math.floor(valetPayBaseCents(order) * VALET_CUT);
            try {
                await User.findByIdAndUpdate(valetId, {
                    $inc: {
                        currentBalance: valetCutCents,
                        totalEarnings: valetCutCents,
                    },
                });
                // Mark order as credited so we don't double-pay on re-saves
                await Order.findByIdAndUpdate(order._id, {
                    creditedValet: true,
                });
                console.log(
                    'Credited valet',
                    valetId.toString(),
                    'with',
                    valetCutCents,
                    'cents'
                );
            } catch (err) {
                // Don't fail the order completion if crediting fails — log and continue
                console.error('Failed to credit valet earnings:', err.message);
            }
        }

        // A parking or a street-cleaning move that ends turns the user's
        // street-cleaning calendar on at that spot (his Nov 4 2026 note).
        // Before the emit, so the phone that hears ORDER_COMPLETED reads it on.
        if (updates.status === 'completed') {
            await cleaningSchedule.adoptFromTrip(order);
        }

        const updateType =
            updates.status === 'completed'
                ? 'ORDER_COMPLETED'
                : updates.parkingLocation
                ? 'PARKING_LOCATION_UPDATE'
                : 'ORDER_UPDATE';

        const orderWithType = {
            ...order.toObject(),
            type: updateType,
        };

        // Broadcast to all relevant parties
        // Removed 2026-08-06: this broadcast went to EVERY connected socket,
        // including browsers. The room-targeted emits directly below deliver the
        // same payload to the only two parties that act on it, and the clients
        // ignore updates for orders that are not their own. Keeping it meant
        // handing every listener the full order document.
        // `order` is populated, so `order.customer` / `order.valet` are
        // documents, not ids — calling toString() on one yields its inspect
        // string ("{ firstName: 'x', _id: ... }") and the emit lands in a room
        // nobody is in. Every live update out of this endpoint was being
        // dropped, including the parking-location move the customer is
        // waiting on. Resolve the id explicitly, and tolerate an order with
        // no valet yet (a customer editing their own order) instead of
        // throwing after the write has already landed.
        const roomId = (party) =>
            party && typeof party === 'object'
                ? party._id && party._id.toString()
                : party && party.toString();

        const customerRoom = roomId(order.customer);
        const valetRoom = roomId(order.valet);
        if (customerRoom) {
            // The booker's room and their linked partner's. The partner's copy
            // has the populated customer cut down to a partner summary.
            await emitToHousehold(req.io, customerRoom, 'orderUpdated', orderWithType);
        }
        if (valetRoom) {
            req.io.to(valetRoom).emit('orderUpdated', orderWithType);
        }

        res.status(200).json({
            success: true,
            message: 'Order updated successfully',
            order,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to update order',
        });
    }
};

/**
 * Every order this person has ever had, and the one place the live code could
 * not be taken off.
 *
 * The valet's half is safe to strip and is stripped below: the only shipped
 * caller that passes `isValet=true` is the history list
 * (screens/PreviousOrdersScreen.js:84), which renders receipts, and the valet
 * side of `fetchLiveOrder` returns before it ever reaches this endpoint
 * (context/OrderContext.js:350).
 *
 * The CUSTOMER's half still carries it, and cannot stop. Both shipped customer
 * surfaces fall back to this list when `hasActiveOrder` doesn't answer, and
 * both then read the code straight off the document they picked:
 *
 *   iOS 2.2.0  context/OrderContext.js:359 -> screens/customer/UserOrderScreen.js:325
 *   /park web  components/park/park-context.tsx:117 -> components/park/tracking.tsx:158,172
 *
 * The web one is not even a fallback. A park the valet has closed out is
 * excluded by `customerActiveOrderQuery`, so the keys-held ticket — the screen
 * that shows the code the customer reads out to get her keys back — is served
 * from this list every time. Blanking it there takes the number off her screen
 * with a valet standing at the car, and neither client can be rebuilt before
 * tomorrow morning. So it stays, and it stays a known hole: closing it needs
 * an authenticated read, not a projection.
 */
exports.getOrdersByUser = async (req, res) => {
    const { userId, isValet } = req.query;

    try {
        const valetSide = isValet === 'true';

        // A linked customer sees every park either of them booked, live and
        // past, in one list — the partner's marked with `bookedBy` (see
        // markBookedBy). The partner's carry their live code on purpose: either
        // of them may be the one standing at the car when it comes back.
        // Unlinked, `householdIds` is just [userId] and this is the same read.
        // The valet side is untouched.
        let household = [];
        let query;
        if (valetSide) {
            query = { valet: userId };
        } else {
            household = await accountLinks.householdIds(userId);
            query = { customer: { $in: household } };
        }

        const orders = await Order.find(query).sort({ pickUpTime: -1 }).exec();
        const partnerId = household[1] || null;

        res.status(200).json({
            success: true,
            message: 'Orders fetched successfully',
            orders: valetSide
                ? orders.map(withoutOtpCode)
                : await markBookedBy(orders, userId, partnerId),
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch orders',
        });
    }
};

exports.createRetrievalOrder = async (req, res) => {
    const {
        customer,
        customerLocation,
        originalOrderId,
        paymentMethod,
        paymentIntentId,
        keysLocation, // where to meet for the keys when the user holds them away from the car
    } = req.body;

    try {
        console.log('Creating retrieval order for original order:', originalOrderId);

        // Find the original parking order
        const originalOrder = await Order.findById(originalOrderId).populate('valet');

        if (!originalOrder) {
            return res.status(404).json({
                success: false,
                message: 'Original order not found',
            });
        }

        // Validate the original order
        if (originalOrder.orderType !== 'parking') {
            return res.status(400).json({
                success: false,
                message: 'Can only create retrieval for parking orders',
            });
        }

        if (originalOrder.status !== 'parked') {
            return res.status(400).json({
                success: false,
                message: 'Car must be parked before requesting retrieval',
            });
        }

        // Ownership gate, widened for the linked partner: either of a linked
        // pair may bring back a park the other one booked. The retrieval is
        // still made FOR THE BOOKER — their order, their card, their name on
        // the valet's job card — with `actedBy` recording who asked for it.
        // `customer` in the body is the caller's own id (the clients never
        // impersonate), so from here on the booker is `parkOwner`.
        const parkOwner = originalOrder.customer.toString();
        const requester = customer ? String(customer) : '';
        const byPartner =
            requester !== parkOwner &&
            (await isPartnerOfBooker(requester, parkOwner));
        if (requester !== parkOwner && !byPartner) {
            return res.status(403).json({
                success: false,
                message: 'Unauthorized: Order belongs to different customer',
            });
        }

        // One retrieval per park. The customer's home screen keeps the
        // "slide to have it brought back" control visible while a retrieval
        // is in flight, so a second slide used to mint a second retrieval
        // order — two valets dispatched to the same car, one of them unpaid.
        // Hand the caller the live one instead; every client already treats
        // `order` in the response as "the retrieval to watch".
        const liveRetrieval = await Order.findOne({
            linkedOrderId: originalOrderId,
            orderType: 'retrieval',
            status: { $in: RETRIEVAL_LIVE_STATUSES },
        });
        if (liveRetrieval) {
            console.log(
                'Retrieval already in flight for order',
                originalOrderId,
                '->',
                liveRetrieval._id.toString()
            );
            return res.status(200).json({
                success: true,
                alreadyRequested: true,
                message: 'A retrieval is already on its way for this car',
                order: liveRetrieval,
            });
        }

        // Retrieval is open to ANY available valet. The original valet
        // doesn't hold the keys anymore (they're with the customer for
        // park-and-retrieve customer flow, or with the front desk for
        // Enterprise) — so requiring them specifically would be wrong and
        // would block the customer when their original valet is offline.
        // The booker's account, not the caller's: a partner asking for the car
        // does not turn the booker's park into (or out of) an Enterprise one.
        const customerDoc = await User.findById(parkOwner).select('isDoorman handoffCodes');
        // Handoff codes follow whoever meets the valet: the one asking.
        const requesterCodes =
            String(customer) === String(parkOwner)
                ? !!(customerDoc && customerDoc.handoffCodes)
                : !!((await User.findById(customer).select('handoffCodes').lean()) || {}).handoffCodes;
        const isEnterpriseRequester = !!customerDoc?.isDoorman;

        // Retrieval legs don't take subscription coverage of their own —
        // linked retrievals are already $0/pre-paid below, which is exactly
        // what "free park + retrieval" needs (the covered PARK is the free
        // one; its return ride was always free once linked).
        const isFreeService = originalOrder.isFreeService || false;
        const eventCode = originalOrder.eventCode;
        const serviceType = originalOrder.serviceType || 'standard';

        // Determine the amount for retrieval.
        // - Standalone retrieval (no originalOrderId): $5 charged to the requester.
        // - Linked retrieval after PARK-AND-RETRIEVE parking: customer pre-paid
        //   the $3 retrieval portion at parking time, so we still record
        //   totalAmount=300 here (so the retrieval valet gets credited 70% on
        //   completion) but mark it isFreeService=true so no charge fires.
        // - Linked retrieval after STANDARD parking: $0 (no separate retrieval
        //   portion was paid), retrieval valet gets nothing.
        const RETRIEVAL_PORTION_CENTS = 300; // $3
        const isParkAndRetrieveLinked =
            !!originalOrderId && serviceType === 'park-and-hold';
        let totalAmount = 500; // $5 in cents (default standalone)
        let finalIsFreeService = isFreeService;
        if (isParkAndRetrieveLinked) {
            totalAmount = RETRIEVAL_PORTION_CENTS;
            finalIsFreeService = true;
        } else if (originalOrderId) {
            totalAmount = 0;
            finalIsFreeService = true;
        } else if (isFreeService) {
            totalAmount = 0;
        }

        // If not free service, ensure payment is verified
        if (!finalIsFreeService && !paymentIntentId) {
            return res.status(400).json({
                success: false,
                message: 'Payment verification required for retrieval order',
            });
        }

        const otpCode = newHandoffCode();
        const otpCreatedAt = new Date();
        const otpExpiresAt = new Date(otpCreatedAt.getTime() + OTP_EXPIRY_RETURN_KEY);

        // Create retrieval order data
        //
        // Customer location for retrieval defaults to the keys-handoff
        // coordinate (where the keys originally changed hands at order
        // start) — that's almost always where the customer/doorman wants
        // the car returned to. Fall back to the parking order's original
        // customerLocation if we never recorded a key drop-off (legacy
        // pre-build-11 orders).
        const defaultRetrievalLocation =
            originalOrder.keyDropoffLocation &&
            typeof originalOrder.keyDropoffLocation.lat === 'number'
                ? {
                      lat: originalOrder.keyDropoffLocation.lat,
                      lng: originalOrder.keyDropoffLocation.lng,
                      streetAddress: originalOrder.keyDropoffLocation.streetAddress,
                  }
                : originalOrder.customerLocation;
        const retrievalOrderData = {
            // Always the booker's (see the gate above). A partner bringing the
            // car back makes a retrieval of the booker's park, on their terms.
            customer: parkOwner,
            ...(byPartner ? { actedBy: requester } : {}),
            customerLocation: customerLocation || defaultRetrievalLocation,
            ...(cleanPoint(keysLocation) ? { keysLocation: cleanPoint(keysLocation) } : {}),
            parkingType: 'retrieval',
            orderType: 'retrieval',
            parkingLocation: originalOrder.parkingLocation,
            duration: 30, // Default 30 minutes for retrieval
            pickUpTime: new Date(),
            status: 'pending', // Start as pending for valet to accept
            paymentMethod: paymentMethod || originalOrder.paymentMethod,
            totalAmount,
            paymentStatus: 'paid',
            // Money follows the park: a cancel refunds against this, so it can
            // only ever be an intent on the booker's own card. A partner has no
            // business attaching one (and no client sends one for a linked
            // retrieval, which is always prepaid or free).
            paymentIntentId: byPartner ? undefined : paymentIntentId,
            linkedOrderId: originalOrderId,
            eventCode,
            isFreeService: finalIsFreeService,
            serviceType,
            // Carry forward Enterprise end-customer + vehicle context so the
            // accepting valet knows who they're meeting and which car.
            ...(originalOrder.endCustomerName
                ? { endCustomerName: originalOrder.endCustomerName }
                : {}),
            ...(originalOrder.endCustomerPhone
                ? { endCustomerPhone: originalOrder.endCustomerPhone }
                : {}),
            ...(originalOrder.vehicle
                ? { vehicle: originalOrder.vehicle }
                : {}),
            // The customer's setting now, not the park's: they may have changed it since.
            handoffCode: requesterCodes,
            otp: {
                code: otpCode,
                createdAt: otpCreatedAt,
                expiresAt: otpExpiresAt,
                verified: false,
                type: 'return_key',
            }
        };

        // If we are already holding this customer's keys — the steady state on
        // the $250 and $300 plans — this retrieval has ONE handoff, not two.
        // The valet holding the keys walks to the car and brings it; there is
        // no trip to the customer to collect anything first. Stamped here
        // because retrievalBornInCustody has to answer off the document.
        try {
            retrievalOrderData.bornInCustody = await curbCustody.weHoldTheKeys(parkOwner);
        } catch (custodyErr) {
            // Fails toward the two-beat flow: an extra trip costs one fee, while
            // wrongly skipping the key pickup sends a valet to a car they cannot
            // open and leaves the customer holding keys nobody asked for.
            console.error('createRetrievalOrder: key-custody check failed:', custodyErr.message);
            retrievalOrderData.bornInCustody = false;
        }

        console.log('Retrieval order data:', retrievalOrderData);

        const retrievalOrder = new Order(retrievalOrderData);
        await retrievalOrder.save();

        console.log('Retrieval order created successfully:', retrievalOrder._id);

        // Update original order to link to retrieval. For Enterprise we also
        // mark the original parking as 'completed' immediately — once
        // retrieval is in flight, the parking phase is conceptually over
        // and the front desk's active list should show only the retrieval.
        // The existing post-retrieval-completion hook (which also sets the
        // linked order to 'completed') becomes a no-op for Enterprise.
        originalOrder.linkedOrderId = retrievalOrder._id;
        if (isEnterpriseRequester) {
            originalOrder.status = 'completed';
        }
        await originalOrder.save();

        // Crediting happens here for Enterprise because we transitioned the
        // parking order to 'completed' via a direct save above (which
        // bypasses the credit hook in `updateOrder`). For non-Enterprise
        // the parking order's normal completion flow still handles this.
        if (
            isEnterpriseRequester &&
            !originalOrder.creditedValet &&
            originalOrder.valet &&
            valetPayBaseCents(originalOrder) > 0
        ) {
            const VALET_CUT = 0.7;
            const parkingValetId =
                typeof originalOrder.valet === 'object'
                    ? originalOrder.valet._id
                    : originalOrder.valet;
            // For park-and-retrieve, $3 of the $13 was for the retrieval
            // valet — strip that out so the parking valet only gets credit
            // for the parking portion (70% × $10 = $7, not 70% × $13).
            const enterprisePayBase = valetPayBaseCents(originalOrder);
            const parkingPortion =
                originalOrder.serviceType === 'park-and-hold'
                    ? Math.max(0, enterprisePayBase - 300)
                    : enterprisePayBase;
            const valetCutCents = Math.floor(parkingPortion * VALET_CUT);
            try {
                await User.findByIdAndUpdate(parkingValetId, {
                    $inc: {
                        currentBalance: valetCutCents,
                        totalEarnings: valetCutCents,
                    },
                });
                await Order.findByIdAndUpdate(originalOrder._id, {
                    creditedValet: true,
                });
                console.log(
                    'Credited Enterprise parking valet',
                    parkingValetId.toString(),
                    'with',
                    valetCutCents,
                    'cents on retrieval request'
                );
            } catch (err) {
                console.error(
                    'Failed to credit Enterprise parking valet:',
                    err.message
                );
            }
        }

        // Emit socket events - use newOrder to trigger ValetHomeScreen update
        req.io.emit('newOrder', retrievalOrder);

        // Also emit to customer as orderUpdated for tracking — to the booker
        // and, when linked, their partner (who may be the one who asked).
        await emitToHousehold(req.io, parkOwner, 'orderUpdated', retrievalOrder);

        // For non-Enterprise: target the original valet specifically. For
        // Enterprise: skip targeted notifications — the broadcast `newOrder`
        // event above already lights up all available valets.
        if (!isEnterpriseRequester && originalOrder.valet && originalOrder.valet._id) {
            req.io.to(originalOrder.valet._id.toString()).emit('newRetrievalRequest', {
                order: retrievalOrder,
                message: 'You have a new retrieval request for a car you parked',
            });
        }

        // Send push notification to valet for retrieval request (non-Enterprise only)
        try {
            // Get valet's Firebase UID
            const valet = !isEnterpriseRequester && originalOrder.valet
                ? await User.findById(originalOrder.valet._id)
                : null;
            if (valet && valet.firebaseUid) {
                // Get FCM token from Firestore
                const admin = require('firebase-admin');
                const valetDoc = await admin.firestore()
                    .collection('users')
                    .doc(valet.firebaseUid)
                    .get();
                
                if (valetDoc.exists && valetDoc.data().fcmToken) {
                    const notificationData = {
                        token: valetDoc.data().fcmToken,
                        title: 'Retrieval Request',
                        body: `Customer requests their car back at ${retrievalOrder.customerLocation.streetAddress.split(',')[0]}`
                    };
                    
                    // Send notification using existing endpoint
                    await axios.post(`http://localhost:${process.env.PORT || 3001}/api/notification/send`, notificationData);
                    console.log('Push notification sent to valet for retrieval request');
                }
            }
        } catch (notificationError) {
            console.error('Error sending retrieval push notification:', notificationError);
            // Don't fail the request if notification fails
        }

        res.status(201).json({
            success: true,
            message: 'Retrieval order created successfully',
            order: retrievalOrder,
        });
    } catch (err) {
        console.error('Retrieval order creation error:', err);
        
        if (err.name === 'ValidationError') {
            const validationErrors = Object.keys(err.errors).map(key => ({
                field: key,
                message: err.errors[key].message,
                value: err.errors[key].value
            }));
            
            return res.status(400).json({
                success: false,
                message: 'Validation failed',
                errors: validationErrors,
            });
        }
        
        res.status(500).json({
            success: false,
            message: err.message || 'Failed to create retrieval order',
            error: err.name,
            stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
        });
    }
};

// Add vehicle information to an order
exports.addVehicleInfo = async (req, res) => {
    const { orderId, vehicle } = req.body;

    try {
        // Validate required vehicle fields
        if (!vehicle || !vehicle.color || !vehicle.model || !vehicle.licensePlate) {
            return res.status(400).json({
                success: false,
                message: 'Vehicle color, model, and license plate are required',
            });
        }

        // Check if keyTagNumber is provided and validate uniqueness among active orders
        if (vehicle.keyTagNumber) {
            const activeStatuses = ['pending', 'accepted', 'in-progress', 'in_progress', 'parked'];
            
            const existingKeyTag = await Order.findOne({
                _id: { $ne: orderId }, // Exclude current order
                'vehicle.keyTagNumber': vehicle.keyTagNumber,
                status: { $in: activeStatuses },
            });

            if (existingKeyTag) {
                return res.status(400).json({
                    success: false,
                    message: `Key tag number '${vehicle.keyTagNumber}' is already in use by an active order`,
                    conflictingOrderId: existingKeyTag._id,
                });
            }
        }

        console.log('Adding vehicle info to order:', orderId, vehicle);
        const order = await Order.findByIdAndUpdate(
            orderId,
            { vehicle },
            { new: true }
        );

        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        // Removed 2026-08-06: this broadcast went to EVERY connected socket,
        // including browsers. The room-targeted emits directly below deliver the
        // same payload to the only two parties that act on it, and the clients
        // ignore updates for orders that are not their own. Keeping it meant
        // handing every listener the full order document.
        await emitToHousehold(req.io, order.customer, 'orderUpdated', {
            ...order.toObject(),
            type: 'VEHICLE_ADDED',
        });
        req.io.to(order.valet.toString()).emit('orderUpdated', {
            ...order.toObject(),
            type: 'VEHICLE_ADDED',
        });

        // What the valet typed is the customer's car: keep it on their
        // account, so the app's Your car screen shows it.
        await copyOrderCarToAccount(order, vehicle);

        res.status(200).json({
            success: true,
            message: 'Vehicle information added successfully',
            order,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to add vehicle information',
        });
    }
};

// Check if a key tag number is available
exports.checkKeyTagAvailability = async (req, res) => {
    const { keyTagNumber } = req.body;

    try {
        if (!keyTagNumber) {
            return res.status(400).json({
                success: false,
                message: 'keyTagNumber is required',
            });
        }

        const activeStatuses = ['pending', 'accepted', 'in-progress', 'in_progress', 'parked'];
        
        const existingKeyTag = await Order.findOne({
            'vehicle.keyTagNumber': keyTagNumber,
            status: { $in: activeStatuses },
        });

        if (existingKeyTag) {
            return res.status(200).json({
                success: true,
                available: false,
                message: `Key tag number '${keyTagNumber}' is already in use`,
                conflictingOrderId: existingKeyTag._id,
            });
        }

        res.status(200).json({
            success: true,
            available: true,
            message: `Key tag number '${keyTagNumber}' is available`,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to check key tag availability',
            error: err.message,
        });
    }
};

// Get today's parked cars for a valet
exports.getTodaysParkedCars = async (req, res) => {
    const { valetId } = req.params;
    const { lat, lng } = req.query;

    try {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        // Find orders that are parked or completed today with vehicle info
        const orders = await Order.find({
            valet: valetId,
            status: { $in: ['parked', 'completed'] },
            updatedAt: { $gte: today, $lt: tomorrow },
            'vehicle.color': { $exists: true },
            'vehicle.model': { $exists: true },
            'vehicle.licensePlate': { $exists: true },
        }).populate('customer', 'firstName lastName phone');

        // Calculate distance if valet location provided
        if (lat && lng) {
            const valetLat = parseFloat(lat);
            const valetLng = parseFloat(lng);
            
            console.log('Valet location for distance calculation:', { valetLat, valetLng });

            // Filter orders that have parking locations
            const ordersWithParkingLocation = orders.filter(order => order.parkingLocation);
            
            if (ordersWithParkingLocation.length > 0) {
                // Prepare destinations for Google Maps Distance Matrix API
                const destinations = ordersWithParkingLocation
                    .map(order => `${order.parkingLocation.lat},${order.parkingLocation.lng}`)
                    .join('|');

                console.log('Calculating distances for', ordersWithParkingLocation.length, 'cars');

                try {
                    // Use Google Maps Distance Matrix API
                    const distanceMatrixResponse = await axios.get(
                        'https://maps.googleapis.com/maps/api/distancematrix/json',
                        {
                            params: {
                                origins: `${valetLat},${valetLng}`,
                                destinations,
                                mode: 'walking',
                                units: 'imperial', // This will return distances in miles/feet
                                key: process.env.REACT_APP_GOOGLE_MAPS_APIKEY,
                            },
                        }
                    );

                    console.log('Distance Matrix API response status:', distanceMatrixResponse.data.status);
                    
                    // Log more details if request was denied
                    if (distanceMatrixResponse.data.status === 'REQUEST_DENIED') {
                        console.error('Google Maps API Request Denied:', distanceMatrixResponse.data.error_message);
                    } else if (distanceMatrixResponse.data.status === 'OK') {
                        console.log('Distance Matrix API Success - First result:', distanceMatrixResponse.data.rows[0]?.elements[0]);
                    }

                    // Process distances and combine with orders
                    const ordersWithDistance = orders.map(order => {
                        const orderObj = order.toObject();
                        
                        if (!order.parkingLocation) {
                            return { ...orderObj, distance: null, distanceText: null };
                        }

                        const orderIndex = ordersWithParkingLocation.findIndex(o => o._id.equals(order._id));
                        if (orderIndex >= 0 && distanceMatrixResponse.data.rows[0]?.elements[orderIndex]) {
                            const element = distanceMatrixResponse.data.rows[0].elements[orderIndex];
                            
                            return {
                                ...orderObj,
                                distance: element.distance?.value || null, // Distance in meters (for sorting)
                                distanceText: element.distance?.text || null, // Human-readable distance (e.g., "0.5 mi", "300 ft")
                            };
                        }

                        return { ...orderObj, distance: null, distanceText: null };
                    });

                    // Sort by distance
                    ordersWithDistance.sort((a, b) => {
                        if (a.distance === null && b.distance === null) return 0;
                        if (a.distance === null) return 1;
                        if (b.distance === null) return -1;
                        return a.distance - b.distance;
                    });

                    return res.status(200).json({
                        success: true,
                        message: 'Today\'s parked cars fetched successfully',
                        orders: ordersWithDistance,
                    });
                } catch (apiError) {
                    console.error('Google Maps API error:', apiError.response?.data || apiError.message);
                    // Fallback to returning orders without distance
                    return res.status(200).json({
                        success: true,
                        message: 'Today\'s parked cars fetched successfully (distance unavailable)',
                        orders: orders.map(order => ({ ...order.toObject(), distance: null, distanceText: null })),
                    });
                }
            } else {
                // No orders have parking locations, but valet location was provided
                return res.status(200).json({
                    success: true,
                    message: 'Today\'s parked cars fetched successfully',
                    orders: orders.map(order => ({ ...order.toObject(), distance: null, distanceText: null })),
                });
            }
        } else {
            // No valet location provided
            return res.status(200).json({
                success: true,
                message: 'Today\'s parked cars fetched successfully',
                orders: orders.map(order => ({ ...order.toObject(), distance: null, distanceText: null })),
            });
        }
    } catch (err) {
        console.error('Error in getTodaysParkedCars:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch today\'s parked cars',
        });
    }
};

// Update parking location for a car
/**
 * Run a submitted code through the handoff it belongs to.
 *
 * Split out of `verifyOTP` because the doorman's share link
 * (controllers/shareController.js) has to walk the SAME beats: follow the
 * link to the leg that owns the handoff, mint a fresh code between a
 * retrieval's two beats, and split the socket so the valet never sees the
 * number the customer is about to say. A second copy of that would be a
 * second place for the two beats to drift apart — and them drifting apart is
 * exactly how a car gets handed to whoever overheard beat 1.
 *
 * Returns the `{ status, body }` its caller should answer with. Shipped iOS
 * builds read that body, so its shape is not ours to change.
 */
const applyOtpVerification = async (order, submittedOtp, io, opts = {}) => {
    // `opts.trusted`: the valet's swipe on an order without handoff codes
    // (confirmHandoff). The code is the order's own, so expiry and the
    // comparison are skipped; everything after them runs exactly as for a
    // code read out at the car.
    // The code the customer is reading out belongs to the leg that owns
    // the handoff, not necessarily to the order the app addressed. See
    // `liveKeyReturnLeg`.
    const handoffLeg = await liveKeyReturnLeg(order);
    if (handoffLeg) {
        console.log(
            'verifyOTP: order',
            String(order._id),
            'has handed its key return to leg',
            String(handoffLeg._id),
            '- verifying against the leg'
        );
        order = handoffLeg;
    }
    const targetOrderId = order._id;

    const otpData = order.otp;
    if (!otpData || !otpData.code) {
        return {
            status: 400,
            body: {
                success: false,
                message: 'No handoff code on this job yet. Save the parking spot first.',
            },
        };
    }

    // Check if OTP is expired - regenerate if needed
    if (!opts.trusted && new Date() > otpData.expiresAt) {
        // Regenerate OTP
        const newOtpCode = newHandoffCode();
        const newOtpCreatedAt = new Date();
        const newOtpExpiresAt = new Date(newOtpCreatedAt.getTime() + OTP_EXPIRY_RETURN_KEY);

        await Order.findByIdAndUpdate(targetOrderId, {
            'otp.code': newOtpCode,
            'otp.createdAt': newOtpCreatedAt,
            'otp.expiresAt': newOtpExpiresAt,
            'otp.verified': false,
        });

        return {
            status: 400,
            body: {
                success: false,
                message: 'That handoff code expired. A new one has been sent.',
                otpRegenerated: true,
            },
        };
    }

    // Verify OTP code. Trimmed: a code read out loud and typed back in
    // arrives with whatever the keypad left on it.
    if (!opts.trusted && otpData.code !== String(submittedOtp).trim()) {
        return {
            status: 400,
            body: {
                success: false,
                message: "That handoff code didn't match. Try again.",
            },
        };
    }

    // Mark OTP as verified with timestamp
    const verifiedAt = new Date();
    const updateData = {
        'otp.verified': true,
        'otp.verifiedAt': verifiedAt,
    };

    // Track verification time based on OTP type
    if (otpData.type === 'order_creation') {
        updateData['otpVerifiedTimes.orderCreation'] = verifiedAt;
    } else if (otpData.type === 'parking_location') {
        updateData['otpVerifiedTimes.parkingLocation'] = verifiedAt;
    } else if (otpData.type === 'return_key') {
        updateData['otpVerifiedTimes.returnKey'] = verifiedAt;
    }

    // A RETRIEVAL has two handoffs, and they must not share a code.
    //
    //   Beat 1 — the valet arrives, reads their code, the customer types it,
    //            and hands over the keys.
    //   Beat 2 — the valet returns with the car, the customer says a code,
    //            the valet types it, and the car is released.
    //
    // A parking order gets its second code for free: `updateCarLocation`
    // regenerates the OTP when the valet parks. Nothing does that on a
    // retrieval, so until now both beats verified against the SAME code —
    // which means anyone who overheard beat 1 could claim the car at beat 2.
    // Beat 1 is identified by `otpVerifiedTimes.returnKey` being unset; once
    // it is stamped, this is beat 2 and the order is finished with.
    //
    // Except on a street-cleaning return leg, which has no beat 1 to be
    // between. The sweep mints that leg for the valet who is already holding
    // the keys — he took them at 8am and kept them through the move — so its
    // single handoff is the one at the end, and `otpVerifiedTimes.returnKey`
    // is unset for the whole of its life because nothing ever collected
    // anything. Reading that as "beat 1" minted a fresh code the moment the
    // keys went back, and the doorman's page then drew it: a number on screen
    // after the car, the keys and the valet were all gone.
    //
    // The exception is asked as `retrievalBornInCustody` and not as
    // `retrievalHasCustody`. They sound like the same question and they are
    // not: custody is "does somebody hold the keys now", which on a sweep leg
    // is true from birth AND is inferred, from the parent, for legs that
    // predate the flag. That inference matches an ordinary retrieval booked
    // against a sweep-touched park — `createRetrievalOrder` re-points the
    // parent's `linkedOrderId` at the new leg — so gating the re-mint on it
    // handed those retrievals one code for both beats and reopened the reuse
    // above. Born-in-custody reads the sweep's own marks off this leg and
    // answers only for the leg that truly has no beat 1.
    const isRetrievalKeyPickup =
        order.orderType === 'retrieval' &&
        otpData.type === 'return_key' &&
        !(order.otpVerifiedTimes && order.otpVerifiedTimes.returnKey) &&
        !retrievalBornInCustody(order);

    if (isRetrievalKeyPickup) {
        const nextCode = newHandoffCode();
        const nextCreatedAt = new Date();
        const nextExpiresAt = new Date(nextCreatedAt.getTime() + OTP_EXPIRY_RETURN_KEY);

        // `otp.*` dotted paths and a whole `otp` object can't co-exist in one
        // $set, so the timestamp is carried over by hand.
        const updatedOrder = await Order.findByIdAndUpdate(
            targetOrderId,
            {
                'otpVerifiedTimes.returnKey': verifiedAt,
                otp: {
                    code: nextCode,
                    createdAt: nextCreatedAt,
                    expiresAt: nextExpiresAt,
                    verified: false,
                    type: 'return_key',
                },
            },
            { new: true }
        );

        // The customer SAYS this one, so only the customer may see it —
        // same split `updateCarLocation` uses for the parking leg.
        if (io && updatedOrder) {
            const orderData = updatedOrder.toObject();
            const orderForValet = { ...orderData, otp: { ...orderData.otp } };
            delete orderForValet.otp.code;

            // "Only the customer" includes their linked partner: either of
            // them may be the one standing at the car saying it.
            await emitToHousehold(io, updatedOrder.customer, 'orderUpdated', {
                ...orderData,
                type: 'RETURN_KEY_OTP_GENERATED',
            });
            if (updatedOrder.valet) {
                io
                    .to(updatedOrder.valet.toString())
                    .emit('orderUpdated', { ...orderForValet, type: 'RETURN_KEY_OTP_GENERATED' });
            }
        }

        // Beat 1 of a retrieval: the valet has just taken the keys.
        await markCollectVerifiedOnConversation(updatedOrder || order);

        return {
            status: 200,
            body: {
                success: true,
                message: 'Code checked. Keys can change hands.',
                otpRegenerated: true,
            },
        };
    }

    await Order.findByIdAndUpdate(targetOrderId, updateData);

    // Beat 1 of a park: the customer has just handed the keys over. Same
    // moment, different OTP type, same flag the valet's button reads.
    if (otpData.type === 'order_creation') {
        await markCollectVerifiedOnConversation(order);
    }

    return {
        status: 200,
        body: {
            success: true,
            message: 'Code checked. Keys can change hands.',
        },
    };
};

exports.applyOtpVerification = applyOtpVerification;
exports.liveKeyReturnLeg = liveKeyReturnLeg;
exports.retrievalHasCustody = retrievalHasCustody;
exports.retrievalBornInCustody = retrievalBornInCustody;
exports.customerActiveOrderQuery = customerActiveOrderQuery;

exports.verifyOTP = async (req, res) => {
    const { orderId, otp } = req.body;

    try {
        if (!orderId || !otp) {
            return res.status(400).json({
                success: false,
                message: 'orderId and otp are required',
            });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        const { status, body } = await applyOtpVerification(order, otp, req.io);
        res.status(status).json(body);
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to verify OTP',
        });
    }
};

/**
 * POST /api/order/confirmHandoff { orderId } — the valet's swipe in place of a
 * code, for a customer without handoff codes. Only the valet on the job, and
 * only on an order made with codes off; the beat it confirms is whichever the
 * order's live code is for, through the same `applyOtpVerification` path.
 */
exports.confirmHandoff = async (req, res) => {
    const { orderId } = req.body || {};
    try {
        if (!orderId) {
            return res.status(400).json({ success: false, message: 'orderId is required' });
        }
        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        if (!order.valet || String(order.valet) !== String(req.callerUserId)) {
            return res.status(403).json({ success: false, message: 'This is not your job.' });
        }
        if (order.handoffCode !== false) {
            return res.status(409).json({
                success: false,
                message: 'This user uses handoff codes. Ask them for the code.',
            });
        }
        if (!order.otp || !order.otp.code || order.otp.verified) {
            return res.status(409).json({ success: false, message: 'There is no handoff to confirm right now.' });
        }
        const { status, body } = await applyOtpVerification(order, order.otp.code, req.io, { trusted: true });
        res.status(status).json(body);
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Failed to confirm the handoff' });
    }
};

exports.updateCarLocation = async (req, res) => {
    const { orderId, parkingLocation } = req.body;

    try {
        const order = await Order.findById(orderId);

        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        // Check if previous OTP has been verified
        // if (!order.otp || !order.otp.verified) {
        //     return res.status(400).json({
        //         success: false,
        //         message: 'Please verify the OTP first before updating parking location',
        //     });
        // }

        // Same rule as updateOrder: only the FIRST park is a park. A valet
        // moving a car they already parked must not silently change the
        // return-key code the customer is holding, un-verify a handoff that
        // already happened, or restamp parkedAt.
        const existingOtp = order.otp;
        const hasLiveReturnKeyOtp =
            existingOtp &&
            existingOtp.code &&
            existingOtp.type === 'return_key' &&
            (existingOtp.verified ||
                (existingOtp.expiresAt && new Date(existingOtp.expiresAt) > new Date()));

        const changes = { parkingLocation };
        let otpExpiresAt = existingOtp && existingOtp.expiresAt;
        if (!hasLiveReturnKeyOtp) {
            // Generate a new handoff code (services/handoffCode: 2 digits)
            const otpCode = newHandoffCode();
            const otpCreatedAt = new Date();
            otpExpiresAt = new Date(otpCreatedAt.getTime() + OTP_EXPIRY_PARKING_LOCATION);
            changes.otp = {
                code: otpCode,
                createdAt: otpCreatedAt,
                expiresAt: otpExpiresAt,
                verified: false,
                type: 'return_key',
            };
        }
        if (!order.parkedAt) {
            changes.parkedAt = new Date();
        }

        const updatedOrder = await Order.findByIdAndUpdate(orderId, changes, {
            new: true,
        });

        // The other way a parked car moves. This endpoint is the valet's
        // "today's parked cars" shuffling screen rather than the park flow, but
        // a managed car moved from here has moved just the same, and custody
        // must follow it or the next sweep dispatch goes to the old block.
        await curbCustody.armSafely({ order: updatedOrder });

        const orderData = updatedOrder.toObject();
        // Don't send the OTP code to the valet — only to the customer. The
        // spread is shallow, so `otp` has to be re-made or deleting the code
        // strips it out of the customer's copy too.
        const orderForValet = { ...orderData, otp: { ...(orderData.otp || {}) } };
        delete orderForValet.otp.code;

        // Removed 2026-08-06: this broadcast went to EVERY connected socket,
        // including browsers. The room-targeted emits directly below deliver the
        // same payload to the only two parties that act on it, and the clients
        // ignore updates for orders that are not their own. Keeping it meant
        // handing every listener the full order document.
        if (order.customer) {
            await emitToHousehold(req.io, order.customer, 'orderUpdated', {
                ...orderData,
                type: 'PARKING_LOCATION_UPDATE',
            });
        }
        if (order.valet) {
            req.io.to(order.valet.toString()).emit('orderUpdated', {
                ...orderForValet,
                type: 'PARKING_LOCATION_UPDATE',
            });
        }

        res.status(200).json({
            success: true,
            message: 'Car location updated successfully.',
            order: {
                ...orderData,
                otp: {
                    expiresAt: otpExpiresAt,
                    verified: !!(updatedOrder.otp && updatedOrder.otp.verified),
                    // Don't send code in response
                }
            },
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to update car location',
        });
    }
};

// Calculate distances for Firebase conversations
exports.calculateConversationDistances = async (req, res) => {
    const { conversations, valetLat, valetLng } = req.body;

    try {
        if (!conversations || !Array.isArray(conversations) || conversations.length === 0) {
            return res.status(200).json({
                success: true,
                distances: {}
            });
        }

        if (!valetLat || !valetLng) {
            return res.status(400).json({
                success: false,
                message: 'Valet location is required'
            });
        }

        // Filter conversations that have parking locations
        const conversationsWithLocation = conversations.filter(
            conv => conv.parkingLocation?.lat && conv.parkingLocation?.lng
        );

        if (conversationsWithLocation.length === 0) {
            return res.status(200).json({
                success: true,
                distances: {}
            });
        }

        // Prepare destinations for Google Maps Distance Matrix API
        const destinations = conversationsWithLocation
            .map(conv => `${conv.parkingLocation.lat},${conv.parkingLocation.lng}`)
            .join('|');

        console.log('Calculating distances for', conversationsWithLocation.length, 'conversations');

        // Use Google Maps Distance Matrix API
        const distanceMatrixResponse = await axios.get(
            'https://maps.googleapis.com/maps/api/distancematrix/json',
            {
                params: {
                    origins: `${valetLat},${valetLng}`,
                    destinations,
                    mode: 'walking',
                    units: 'imperial',
                    key: process.env.REACT_APP_GOOGLE_MAPS_APIKEY,
                },
            }
        );

        console.log('Distance Matrix API response status:', distanceMatrixResponse.data.status);

        if (distanceMatrixResponse.data.status !== 'OK') {
            console.error('Google Maps API error:', distanceMatrixResponse.data.error_message);
            return res.status(200).json({
                success: true,
                distances: {}
            });
        }

        // Create distance map
        const distances = {};
        conversationsWithLocation.forEach((conv, index) => {
            if (distanceMatrixResponse.data.rows[0]?.elements[index]) {
                const element = distanceMatrixResponse.data.rows[0].elements[index];
                distances[conv._id] = {
                    distance: element.distance?.value || null,
                    distanceText: element.distance?.text || null
                };
            }
        });

        return res.status(200).json({
            success: true,
            distances
        });
    } catch (err) {
        console.error('Error calculating conversation distances:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to calculate distances',
            error: err.message
        });
    }
};

// Subscriptions v2: attach the customer's live subscription (or null) for
// the per-order coverage decision inside createOrder. The pre-v2 behavior —
// a blanket req.hasSubscription that zeroed EVERY order for a subscriber —
// is retired; entitlements are now per-tier and per-usage, decided by
// subscriptionService.evaluateParkCoverage. Since accounts can be linked
// (2026-09-23) "the customer's" plan means their household's — see below.
exports.validateSubscriptionForOrder = async (req, res, next) => {
    const { customer } = req.body;

    try {
        if (!customer) {
            return res.status(400).json({
                success: false,
                message: 'Customer ID is required',
            });
        }

        const user = await User.findById(customer);
        if (!user) {
            console.log('User not found with ID:', customer);
            return res.status(404).json({
                success: false,
                message: 'User not found',
            });
        }

        req.user = user;

        // Whose booking this is. A new park is the caller's own. A retrieval
        // is made for whoever BOOKED the park — a linked partner bringing the
        // other one's car back gets a retrieval of the booker's park, on the
        // booker's terms (createRetrievalOrder) — so the plan that answers for
        // it is looked up for the booker too. A stranger's id is left alone
        // here; createRetrievalOrder refuses them.
        let bookerId = String(customer);
        if (req.body.originalOrderId) {
            const park = await Order.findById(req.body.originalOrderId)
                .select('customer')
                .lean()
                .catch(() => null);
            const owner = park && park.customer ? String(park.customer) : null;
            if (owner && owner !== bookerId && (await accountLinks.isLinkedPair(bookerId, owner))) {
                bookerId = owner;
            }
        }

        // The HOUSEHOLD's plan: the booker's own, else the one their linked
        // partner holds. It is stamped on a covered park as-is, so the pair's
        // parks count against one weekly move cap and one free park a day
        // (aspMovesUsedThisWeek / freeParksUsedToday count by plan id, not by
        // customer). Whether it may cover THIS park — one park at a time
        // across the pair — is createOrder's question, at its coverage point.
        const { sub } = await accountLinks.getHouseholdSubscription(bookerId);
        req.subscription = sub;
        next();
    } catch (err) {
        console.error('Subscription validation error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to validate subscription',
            error: err.message,
        });
    }
};

// Generate OTP for returning keys
exports.generateReturnKeyOtp = async (req, res) => {
    const { orderId } = req.body;

    try {
        const order = await Order.findById(orderId);

        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        // Generate the key-return handoff code (2 digits)
        const otpCode = newHandoffCode();
        const otpCreatedAt = new Date();
        const otpExpiresAt = new Date(otpCreatedAt.getTime() + OTP_EXPIRY_RETURN_KEY);

        const updatedOrder = await Order.findByIdAndUpdate(
            orderId,
            {
                otp: {
                    code: otpCode,
                    createdAt: otpCreatedAt,
                    expiresAt: otpExpiresAt,
                    verified: false,
                    type: 'return_key',
                }
            },
            { new: true }
        ).populate('customer valet');

        const orderData = updatedOrder.toObject();
        
        // Don't send OTP code to valet, only to customer
        const orderForValet = { ...orderData };
        delete orderForValet.otp.code;

        // Emit socket events
        // Removed 2026-08-06: this broadcast went to EVERY connected socket,
        // including browsers. The room-targeted emits directly below deliver the
        // same payload to the only two parties that act on it, and the clients
        // ignore updates for orders that are not their own. Keeping it meant
        // handing every listener the full order document.
        // The booker's room and their linked partner's; `customer` is
        // populated here, and the partner's copy carries only its summary.
        await emitToHousehold(req.io, order.customer, 'orderUpdated', {
            ...orderData,
            type: 'RETURN_KEY_OTP_GENERATED',
        });
        req.io.to(order.valet.toString()).emit('orderUpdated', {
            ...orderForValet,
            type: 'RETURN_KEY_OTP_GENERATED',
        });

        res.status(200).json({
            success: true,
            message: 'Return key OTP generated successfully',
            order: {
                _id: orderData._id,
                otp: {
                    expiresAt: otpExpiresAt,
                    verified: false,
                    type: 'return_key',
                    // Don't send code in response
                }
            },
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            success: false,
            message: 'Failed to generate return key OTP',
            error: err.message,
        });
    }
};

// Check ASP orders and handle notifications and automatic retrieval order creation
// Core ASP sweep pass — valet reminder pushes 10 min before asp_time, and
// the automatic return order at asp_time. Shared by the server interval
// (server.js, ASP_SWEEP_ENABLED gate) and the manual HTTP trigger below.
// The old EC2 deployment ran this on an interval; the Render migration lost
// that caller, which silently killed ASP auto-returns until now.
const runAspSweep = async (io, now = new Date()) => {
    {
        // Find all ASP orders that are parked and have asp_time set
        const aspOrders = await Order.find({
            aspMode: true,
            asp_time: { $exists: true, $ne: null },
            // In away mode the valet takes the keys at pickup and keeps them
            // for days. Whether the order was ever stamped `parked` is
            // bookkeeping — the car is in the valet's hands either way, and
            // the customer has paid for every scheduled move plus the return.
            // Gating this on `parked` alone made a job the valet never closed
            // out invisible to both halves below: no move reminder ever fired
            // and no return leg was ever minted, silently, with the car still
            // on the street. Three live orders were in exactly that state.
            $or: [
                { status: 'parked' },
                { awayMode: true, status: { $in: ['accepted', 'in_progress', 'in-progress'] } },
            ],
            linkedOrderId: { $exists: false } // Only original parking orders, not retrieval orders
        }).populate('valet customer');

        const results = {
            notificationsSent: [],
            retrievalOrdersCreated: [],
            errors: []
        };

        for (const order of aspOrders) {
            try {
                const aspTime = new Date(order.asp_time);
                const tenMinutesBeforeAsp = new Date(aspTime.getTime() - 10 * 60 * 1000);

                // Away mode: while the car is parked and the customer is
                // gone, remind the valet to move it for each scheduled
                // street-cleaning slot. Keys are already with the valet, so
                // this is a push + done — no customer interaction, no new
                // orders. Deduped per occurrence via awayReminderLastKey.
                if (order.awayMode && order.awayDays && order.awayDays.length > 0 && order.valet) {
                    const { nextNyOccurrence, nyDateKey } = require('../services/nyTime');
                    for (const day of order.awayDays) {
                        const occ = nextNyOccurrence(day, new Date(now.getTime() - 10 * 60 * 1000));
                        if (!occ) continue;
                        const distanceMs = occ.getTime() - now.getTime();
                        if (distanceMs > 15 * 60 * 1000 || distanceMs < -10 * 60 * 1000) continue;
                        if (occ.getTime() >= aspTime.getTime()) continue; // return day — normal flow handles it
                        const key = `${nyDateKey(occ)}:${day.hour}:${day.minute}`;
                        if (order.awayReminderLastKey === key) continue;
                        try {
                            const { sendPushNotification } = require('./notificationController');
                            await sendPushNotification(
                                order.valet.firebaseUid,
                                'Street cleaning — move the car',
                                `Away-mode car at ${order.customerLocation?.streetAddress || 'the saved address'}: sweep starts soon. Move it, then re-park after.`,
                                { orderId: order._id.toString(), type: 'AWAY_MOVE_REMINDER' }
                            );
                        } catch (pushErr) {
                            console.error('Away move push failed:', pushErr.message);
                        }
                        if (io) {
                            io.to(order.valet._id.toString()).emit('aspNotification', {
                                orderId: order._id,
                                message: 'Away-mode car: street cleaning starts soon — move and re-park it.',
                                type: 'AWAY_MOVE_REMINDER',
                            });
                        }
                        order.awayReminderLastKey = key;
                        await order.save();
                        results.notificationsSent.push({
                            orderId: order._id,
                            valetId: order.valet._id,
                            message: `Away move reminder (${key})`,
                        });
                    }
                }
                
                // Check if we should send notification (10 minutes before asp_time)
                if (now >= tenMinutesBeforeAsp && now < aspTime && !order.aspNotificationSent) {
                    // Send push notification to valet
                    if (order.valet) {
                        const { sendPushNotification } = require('./notificationController');
                        
                        const pushResult = await sendPushNotification(
                            order.valet.firebaseUid,
                            'ASP Service Reminder',
                            'Your ASP service will end in 10 minutes. Please prepare to move the car back to the original location.',
                            {
                                orderId: order._id.toString(),
                                type: 'ASP_REMINDER',
                                aspTime: aspTime.toISOString(),
                            }
                        );

                        console.log(`ASP push notification sent to valet ${order.valet._id}:`, pushResult);
                    }

                    // Also send Socket.IO notification for real-time updates
                    if (io && order.valet) {
                        io.to(order.valet._id.toString()).emit('aspNotification', {
                            orderId: order._id,
                            message: 'Your ASP service will end in 10 minutes. Please prepare to move the car back to the original location.',
                            type: 'ASP_REMINDER',
                            aspTime: aspTime,
                        });

                        console.log(`ASP Socket.IO notification sent to valet ${order.valet._id} for order ${order._id}`);
                    }

                    // Mark notification as sent
                    order.aspNotificationSent = true;
                    await order.save();

                    results.notificationsSent.push({
                        orderId: order._id,
                        valetId: order.valet?._id,
                        message: 'Push notification sent 10 minutes before ASP time'
                    });
                }

                // Check if asp_time has been reached - create automatic retrieval order
                if (now >= aspTime && !order.linkedOrderId) {
                    if (!order.valet) {
                        // A parked ASP order with no valet on record shouldn't
                        // exist; skip it rather than crash the whole sweep.
                        continue;
                    }
                    // A street-cleaning move stays one job: the valet finishes
                    // it on the move itself and the swipe completes it. Only
                    // away mode and a managed car's move get a return leg.
                    if (isPlainSweepMove(order) && !(await custodyFollowsMove(order))) {
                        continue;
                    }
                    // This used to bail out if the valet had any other live
                    // order, which meant a busy valet's ASP car was never
                    // moved and nobody was told — the sweep just logged and
                    // walked away. Valets carry several jobs now, and this
                    // leg is theirs by definition (they're holding the keys),
                    // so it always gets minted.
                    {
                        // Generate OTP for the retrieval order
                        const otpCode = newHandoffCode();
                        const otpCreatedAt = new Date();
                        const otpExpiresAt = new Date(otpCreatedAt.getTime() + OTP_EXPIRY_RETURN_KEY);

                        // Create automatic retrieval order
                        const retrievalOrderData = {
                            customer: order.customer._id,
                            customerLocation: order.customerLocation,
                            parkingType: 'retrieval',
                            orderType: 'retrieval',
                            // A valet who never recorded where they parked
                            // leaves this empty, and a return leg with no
                            // location renders as a blank job. The pickup
                            // address is the honest fallback — it is where the
                            // car is going back to, and the valet holding the
                            // keys knows where they left it.
                            parkingLocation: order.parkingLocation?.lat
                                ? order.parkingLocation
                                : order.customerLocation,
                            duration: 30,
                            pickUpTime: now,
                            status: 'accepted',
                            paymentMethod: order.paymentMethod,
                            totalAmount: 0,
                            paymentStatus: 'paid',
                            linkedOrderId: order._id,
                            eventCode: order.eventCode,
                            isFreeService: true,
                            serviceType: order.serviceType || 'standard',
                            // Carry the sweep flag onto the return leg. It's
                            // what tells the customer app there is no keys
                            // handoff to wait on (the valet has had them since
                            // the sweep started) and what stops `cancelOrder`
                            // from standing down a valet who is already in the
                            // car. Without it this leg looks like an ordinary
                            // retrieval that nobody has touched yet.
                            aspMode: true,
                            // This leg never passes through acceptOrder — the
                            // sweep mints it already accepted — so nothing else
                            // would ever give it a conversation. Without one,
                            // every chat write keyed off the order (arrival
                            // notice, parked message, payment link) throws on an
                            // empty document path. It's the return leg of the
                            // parent park, same customer and same valet, so it
                            // belongs in the parent's thread.
                            conversationId: order.conversationId,
                            // Codes off stays off for the return (Nov 4: the leg
                            // left it unset, which reads as codes on, so a
                            // codes-off user was asked for a code and the
                            // valet's confirm was refused).
                            ...(typeof order.handoffCode === 'boolean' ? { handoffCode: order.handoffCode } : {}),
                            valet: order.valet._id, // Assign same valet
                            // The leg is born accepted, so it never passes
                            // through `acceptOrder` and nothing else ever
                            // stamps this. Legs without it read as accepted by
                            // nobody at no time: `valetCancelOrder` computes
                            // its cooldown from `acceptedAt + 3min` and treats
                            // a missing stamp as the epoch, so the valet could
                            // stand the return leg down the instant the sweep
                            // minted it.
                            acceptedAt: now,
                            otp: {
                                code: otpCode,
                                createdAt: otpCreatedAt,
                                expiresAt: otpExpiresAt,
                                verified: false,
                                type: 'return_key',
                            }
                        };

                        // DB-level dedup for the return leg: one LIVE child
                        // per parent, enforced by the unique sparse
                        // autoBookKey index no matter how many sweep passes
                        // race. A cancelled child (valet backed out, then
                        // auto-cancel reaped it and restored the parent) must
                        // not satisfy the dedup — release its key and mint a
                        // fresh leg, or the parent gets re-linked to a dead
                        // order and the car never comes back.
                        retrievalOrderData.autoBookKey = `aspreturn:${order._id}`;

                        let retrievalOrder = new Order(retrievalOrderData);
                        try {
                            await retrievalOrder.save();
                        } catch (saveErr) {
                            if (saveErr && saveErr.code === 11000) {
                                const holder = await Order.findOne({
                                    autoBookKey: `aspreturn:${order._id}`,
                                });
                                if (holder && holder.status !== 'cancelled') {
                                    retrievalOrder = holder;
                                } else if (holder) {
                                    await Order.updateOne(
                                        { _id: holder._id },
                                        { $unset: { autoBookKey: 1 } }
                                    );
                                    retrievalOrder = new Order(retrievalOrderData);
                                    await retrievalOrder.save();
                                } else {
                                    throw saveErr;
                                }
                            } else {
                                throw saveErr;
                            }
                        }

                        // Update original order to link to retrieval and mark as completed
                        order.linkedOrderId = retrievalOrder._id;
                        order.aspOrderCreated = true;
                        order.status = 'parked';
                        // The sweep's park is finished at this point — the
                        // return leg is its own order now.
                        order.parkClosedAt = order.parkClosedAt || new Date();
                        // One code in the world for this pair. Both orders sit
                        // on the same chat for the rest of the job, so the
                        // parent must stop advertising the return-key code
                        // `updateCarLocation` minted when the car was parked:
                        // the customer's app has moved on to the leg's, and a
                        // valet app still bound to the parent would read the
                        // dead one out. `verifyOTP` routes the check to the leg
                        // whichever order the client addresses.
                        if (retrievalOrder.otp && retrievalOrder.otp.code) {
                            order.otp = {
                                code: retrievalOrder.otp.code,
                                createdAt: retrievalOrder.otp.createdAt,
                                expiresAt: retrievalOrder.otp.expiresAt,
                                verified: false,
                                type: 'return_key',
                            };
                        }
                        await order.save();

                        // Emit socket events
                        if (io) {
                            io.emit('newOrder', retrievalOrder);
                            await emitToHousehold(io, order.customer._id, 'orderUpdated', retrievalOrder);

                            // Notify valet about automatic retrieval order
                            io.to(order.valet._id.toString()).emit('newRetrievalRequest', {
                                order: retrievalOrder,
                                message: 'Automatic retrieval order created for ASP service completion',
                                isAutomatic: true,
                            });
                        }

                        console.log(`Automatic retrieval order created for ASP order ${order._id}`);

                        results.retrievalOrdersCreated.push({
                            originalOrderId: order._id,
                            retrievalOrderId: retrievalOrder._id,
                            valetId: order.valet._id,
                            customerId: order.customer._id,
                            message: 'Automatic retrieval order created at ASP time'
                        });
                    }
                }
            } catch (orderError) {
                console.error(`Error processing ASP order ${order._id}:`, orderError);
                results.errors.push({
                    orderId: order._id,
                    error: orderError.message
                });
            }
        }

        return results;
    }
};

exports.runAspSweep = runAspSweep;

// --- Away charge ledger ------------------------------------------------
// An away order can be paid in two charges: the $1 deposit at booking and
// the balance once the valet sets the schedule. Refunds must be able to
// reach both, so they walk this ledger newest-first instead of assuming a
// single PaymentIntent.

// The ledger, seeding the deposit from the order if it isn't recorded yet.
// Safe to call before the first balance charge — at that point awayPaidCents
// is still exactly what the deposit charged.
const awayChargeLedger = (order) => {
    const ledger = (order.awayCharges || []).map((c) => ({
        paymentIntentId: c.paymentIntentId,
        amountCents: c.amountCents || 0,
        refundedCents: c.refundedCents || 0,
        at: c.at,
    }));
    // A booking gift card money paid part of only put the rest on the card.
    const bookingGift = ((order.giftSpends || []).find((g) => g.tag === 'order') || {}).cents || 0;
    if (!ledger.length && order.paymentIntentId && (order.awayPaidCents || 0) - bookingGift > 0) {
        ledger.push({
            paymentIntentId: order.paymentIntentId,
            amountCents: order.awayPaidCents - bookingGift,
            refundedCents: 0,
            at: order.createdAt,
        });
    }
    return ledger;
};

// Refund `cents` across an away order's charges, newest first. Returns what
// was actually refunded; the caller decides what a shortfall means.
const refundAwayCharges = async (order, cents) => {
    if (!stripe || cents <= 0) return { refundedCents: 0, ledger: awayChargeLedger(order) };
    const ledger = awayChargeLedger(order);
    let remaining = cents;
    let refunded = 0;
    for (let i = ledger.length - 1; i >= 0 && remaining > 0; i--) {
        const entry = ledger[i];
        const available = Math.max(0, (entry.amountCents || 0) - (entry.refundedCents || 0));
        if (!entry.paymentIntentId || available <= 0) continue;
        const take = Math.min(available, remaining);
        try {
            await stripe.refunds.create({ payment_intent: entry.paymentIntentId, amount: take });
            entry.refundedCents = (entry.refundedCents || 0) + take;
            remaining -= take;
            refunded += take;
        } catch (err) {
            console.error(
                `Away refund failed on ${entry.paymentIntentId} for ${take}c:`,
                err.message
            );
        }
    }
    // What the cards can't take back goes to the gift balance that paid it.
    if (remaining > 0) {
        const back = await giftBalance.giveBack(order, remaining, `away-${order.giftReturnedCents || 0}`);
        remaining -= back;
        refunded += back;
    }
    return { refundedCents: refunded, shortfallCents: cents - refunded, ledger };
};

// How many scheduled sweep slots land inside an away window (NY time).
// The single pricing truth for away "moves" orders: booking, valet
// correction, and the reconciler below all count moves this way.
const countAwayMoves = (start, end, days) => {
    const { nextNyOccurrence } = require('../services/nyTime');
    let count = 0;
    for (const day of days || []) {
        let cursor = new Date(start.getTime() + 1000);
        for (;;) {
            const occ = nextNyOccurrence(day, cursor);
            if (!occ || occ.getTime() >= end.getTime()) break;
            count++;
            cursor = new Date(occ.getTime() + 60 * 1000);
        }
    }
    return count;
};
exports.countAwayMoves = countAwayMoves;

// Away mode: set or correct the street-cleaning schedule on a live away
// order, then TRUE UP THE BILL. Built for the valet who reads the signs at
// the car — customers who aren't sure of their sweep days book unbilled,
// and whoever holds the keys fills the schedule in here. What the valet
// saves is what the customer pays: the difference against anything already
// charged is collected from the saved card (or refunded to the original
// payment). Reminders pick the new days up on the next sweep tick.
exports.setAwaySchedule = async (req, res) => {
    const { orderId, awayDays } = req.body;
    try {
        if (!orderId || !Array.isArray(awayDays)) {
            return res.status(400).json({
                success: false,
                message: 'orderId and awayDays are required',
            });
        }
        for (const d of awayDays) {
            if (
                !d ||
                !Number.isInteger(d.weekday) || d.weekday < 0 || d.weekday > 6 ||
                !Number.isInteger(d.hour) || d.hour < 0 || d.hour > 23 ||
                !Number.isInteger(d.minute) || d.minute < 0 || d.minute > 59
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'each away day needs weekday 0-6, hour 0-23, minute 0-59',
                });
            }
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        if (!order.awayMode) {
            return res.status(400).json({ success: false, message: 'Not an away order' });
        }
        if (order.awayService === 'hold') {
            return res.status(400).json({
                success: false,
                message: "This away order is a flat hold — it doesn't include street-cleaning moves.",
            });
        }
        if (['completed', 'cancelled'].includes(order.status)) {
            return res.status(400).json({ success: false, message: 'Order is closed' });
        }

        order.awayDays = awayDays.map(({ weekday, hour, minute }) => ({ weekday, hour, minute }));
        order.awayReminderLastKey = undefined;

        // ---- billing true-up (skipped for free/test and covered orders) ----
        let billing = null;
        const billable =
            !order.isFreeService &&
            !order.coveredBySubscription &&
            order.paymentStatus === 'paid';
        if (billable) {
            const PricingConfig = require('../models/PricingConfig');
            let aspCents = 1500;
            try {
                aspCents = (await PricingConfig.getSingleton()).aspCents || 1500;
            } catch (cfgErr) {
                console.error('setAwaySchedule pricing config error:', cfgErr.message);
            }
            const priceCents =
                countAwayMoves(new Date(order.pickUpTime), new Date(order.asp_time), order.awayDays) *
                aspCents;
            const paidCents = Number.isFinite(order.awayPaidCents)
                ? order.awayPaidCents
                : order.totalAmount || 0;
            const delta = priceCents - paidCents;

            if (delta === 0) {
                order.awayBilling = { status: 'settled', lastDeltaCents: 0, at: new Date() };
            } else if (delta > 0) {
                // Gift card money first; the saved card pays the rest.
                const giftTag = `away-${(order.giftSpends || []).length}-${paidCents}-${priceCents}`;
                let giftCents = 0;
                try {
                    if (!stripe) throw new Error('Stripe not configured');
                    giftCents = await giftBalance.takeGift(order, delta, giftTag, {
                        minCardCents: giftBalance.MIN_CARD_CENTS,
                    });
                    const cardCents = delta - giftCents;
                    // Ledger the balance charge alongside the deposit (seeded
                    // here on first reconciliation) so refunds can reach both.
                    const ledger = awayChargeLedger(order);
                    if (cardCents > 0) {
                        const customer = await User.findById(order.customer).select('stripeCustomerId');
                        if (!customer?.stripeCustomerId) throw new Error('No saved payment method on file');
                        const pms = await stripe.paymentMethods.list({
                            customer: customer.stripeCustomerId,
                            type: 'card',
                            limit: 1,
                        });
                        if (!pms.data.length) throw new Error('No saved card on file');
                        const pi = await stripe.paymentIntents.create({
                            amount: cardCents,
                            currency: 'usd',
                            customer: customer.stripeCustomerId,
                            payment_method: pms.data[0].id,
                            off_session: true,
                            confirm: true,
                            description: `Away-mode street-cleaning moves (order ${order._id})`,
                            metadata: {
                                type: 'away_moves',
                                orderId: order._id.toString(),
                                customerId: String(order.customer),
                            },
                        });
                        ledger.push({
                            paymentIntentId: pi.id,
                            amountCents: cardCents,
                            refundedCents: 0,
                            at: new Date(),
                        });
                        order.paymentIntentId = order.paymentIntentId || pi.id;
                    }
                    order.awayCharges = ledger;
                    order.awayPaidCents = priceCents;
                    order.totalAmount = priceCents;
                    order.awayBilling = { status: 'settled', lastDeltaCents: delta, at: new Date() };
                } catch (chargeErr) {
                    if (giftCents > 0) await giftBalance.giveBack(order, giftCents, `${giftTag}-undo`);
                    console.error('Away schedule charge failed:', chargeErr.message);
                    order.awayBilling = {
                        status: 'charge_failed',
                        lastDeltaCents: delta,
                        at: new Date(),
                        error: chargeErr.message,
                    };
                }
            } else {
                // Schedule came out cheaper than what was charged — hand the
                // difference back across the charges that took it (the
                // balance charge first, then the deposit).
                try {
                    const result = await refundAwayCharges(order, -delta);
                    order.awayCharges = result.ledger;
                    order.awayPaidCents = priceCents;
                    order.totalAmount = priceCents;
                    if (result.shortfallCents > 0 && stripe) {
                        throw new Error(
                            `only ${result.refundedCents}c of ${-delta}c could be refunded`
                        );
                    }
                    order.awayBilling = { status: 'settled', lastDeltaCents: delta, at: new Date() };
                } catch (refundErr) {
                    console.error('Away schedule refund failed:', refundErr.message);
                    order.awayBilling = {
                        status: 'refund_failed',
                        lastDeltaCents: delta,
                        at: new Date(),
                        error: refundErr.message,
                    };
                }
            }
            billing = order.awayBilling;
        }

        await order.save();

        // Tell the customer their schedule (and bill) is set — best-effort.
        try {
            const customer = await User.findById(order.customer).select('firebaseUid');
            if (customer?.firebaseUid) {
                const { sendPushNotification } = require('./notificationController');
                const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
                const daysLabel = order.awayDays
                    .map((d) => `${dayNames[d.weekday]} ${d.hour}:${String(d.minute).padStart(2, '0')}`)
                    .join(', ');
                const billLine =
                    billing?.status === 'settled' && billing.lastDeltaCents > 0
                        ? ` You've been charged $${(billing.lastDeltaCents / 100).toFixed(2)}.`
                        : billing?.status === 'settled' && billing.lastDeltaCents < 0
                        ? ` $${(-billing.lastDeltaCents / 100).toFixed(2)} is on its way back to your card.`
                        : '';
                await sendPushNotification(
                    customer.firebaseUid,
                    'Sweep schedule set',
                    `Your valet set the street-cleaning schedule: ${daysLabel}.${billLine}`,
                    { orderId: String(order._id), type: 'AWAY_SCHEDULE_SET' }
                );
            }
        } catch (pushErr) {
            console.error('Away schedule push failed:', pushErr.message);
        }

        if (req.io) {
            await emitToHousehold(req.io, order.customer, 'orderUpdated', {
                type: 'ORDER_UPDATE',
                order,
            });
        }

        res.status(200).json({ success: true, order, billing });
    } catch (err) {
        console.error('setAwaySchedule error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to set away schedule',
            error: err.message,
        });
    }
};

// Manual HTTP trigger (admin/debug); the interval in server.js is the real caller.
exports.checkAspOrders = async (req, res) => {
    try {
        const now = new Date();
        const results = await runAspSweep(req.io, now);
        res.status(200).json({
            success: true,
            message: 'ASP orders checked successfully',
            data: results,
            timestamp: now,
        });
    } catch (err) {
        console.error('ASP order check error:', err);
        res.status(500).json({
            success: false,
            message: 'Failed to check ASP orders',
            error: err.message,
        });
    }
};

// --- Cancel order (customer-initiated) ---
// Marks the order cancelled, issues a Stripe refund if payment was taken, and emits
// ORDER_CANCELLED socket events so:
//   - Other valets drop this order from their pending-orders list (global emit)
//   - The assigned valet (if any) gets kicked out of their active-order view
//   - The customer's UI clears the active-order state
exports.cancelOrder = async (req, res) => {
    const { orderId, userId } = req.body;
    try {
        if (!orderId || !userId) {
            return res.status(400).json({
                success: false,
                message: 'orderId and userId are required',
            });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({
                success: false,
                message: 'Order not found',
            });
        }

        // Authz: only the customer who created the order can cancel it — or
        // their linked partner (ownership gate, widened for the pair). The
        // refund below still goes back to the booker's own charge; it is read
        // off the order, never off the caller.
        const cancelledByPartner =
            String(order.customer) !== String(userId) &&
            (await isPartnerOfBooker(userId, order.customer));
        if (String(order.customer) !== String(userId) && !cancelledByPartner) {
            return res.status(403).json({
                success: false,
                message: 'You can only cancel your own orders',
            });
        }

        // Can only cancel orders that aren't already done. Completed/cancelled orders are terminal.
        const cancellableStatuses = ['pending', 'accepted', 'in-progress', 'in_progress', 'parked'];
        if (!cancellableStatuses.includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot cancel an order that is ${order.status}`,
            });
        }

        // A retrieval stays on 'accepted' from the moment a valet takes it
        // until the car is handed back, so status alone can't tell "a valet is
        // walking over" from "a valet is driving your car". The key-handoff
        // stamp can. Once it's set, cancelling would strand a valet holding
        // keys to a car nobody is expecting back.
        if (await retrievalHasCustody(order)) {
            return res.status(400).json({
                success: false,
                code: 'RETRIEVAL_IN_CUSTODY',
                message:
                    'Your valet already has the keys and is bringing the car to you. Message or call them to sort out a change.',
            });
        }

        // Attempt Stripe refund if payment was taken. Don't block cancellation if refund fails —
        // the order should still be cancelled so the valet doesn't show up. Any failed refund
        // can be handled manually from the Stripe dashboard.
        let refundResult = null;
        if (order.paymentStatus === 'paid' && order.awayMode && stripe) {
            // Away orders can hold two charges (deposit + the balance the
            // valet's schedule triggered). Give back everything they took,
            // not just the PaymentIntent on the order.
            try {
                const owed = order.awayPaidCents ?? order.totalAmount ?? 0;
                const result = await refundAwayCharges(order, owed);
                order.awayCharges = result.ledger;
                refundResult = {
                    amount: result.refundedCents,
                    status: result.shortfallCents > 0 ? 'partial' : 'succeeded',
                };
                if (result.shortfallCents > 0) {
                    console.error(
                        'Away cancel refund short by',
                        result.shortfallCents,
                        'cents on order',
                        orderId
                    );
                }
                console.log('Away refund issued for cancelled order:', orderId, result.refundedCents);
            } catch (refundErr) {
                console.error('Away refund failed for cancelled order:', orderId, refundErr.message);
                refundResult = { error: refundErr.message };
            }
        } else if (order.paymentStatus === 'paid' && order.paymentIntentId && stripe) {
            try {
                const refund = await stripe.refunds.create({
                    payment_intent: order.paymentIntentId,
                    reason: 'requested_by_customer',
                });
                refundResult = {
                    id: refund.id,
                    amount: refund.amount,
                    status: refund.status,
                };
                console.log('Refund issued for cancelled order:', orderId, '->', refund.id);
            } catch (refundErr) {
                console.error('Refund failed for cancelled order:', orderId, refundErr.message);
                refundResult = { error: refundErr.message };
            }
        }

        // Mark cancelled
        order.status = 'cancelled';
        // Audit only: the booker's partner called it off.
        if (cancelledByPartner) order.actedBy = userId;
        await order.save();

        await curbCustody.closeSafely({ orderId: order._id, reason: 'cancelled' });

        // Gift card money spent on it goes back to their gift balance.
        await giftBalance.giveBack(order, undefined, 'cancel');

        // If this is a linked retrieval order (parking → retrieval pair), put
        // the parking order back exactly where it was so the customer can ask
        // again. Same helper the auto-cancel cron uses for stale retrievals.
        const restoredParkingOrder = await restoreParkingAfterRetrievalCancel(order);

        // Socket notifications
        const cancelledPayload = { type: 'ORDER_CANCELLED', order };
        // Global emit — any valet with this order in their pending list drops it
        req.io.emit('orderUpdated', cancelledPayload);
        // Direct emit to customer's room (and their linked partner's) so their
        // UI clears the active order
        await emitToHousehold(req.io, order.customer, 'orderUpdated', cancelledPayload);
        // Direct emit to assigned valet's room (if any)
        if (order.valet) {
            req.io.to(String(order.valet)).emit('orderUpdated', cancelledPayload);
        }
        // Hand the customer their park back in the same breath. Without this
        // the app clears the retrieval and has nothing to show until the next
        // poll lands, which reads as "my car disappeared".
        if (restoredParkingOrder) {
            await emitToHousehold(req.io, order.customer, 'orderUpdated', {
                type: 'RETRIEVAL_CANCELLED_PARK_RESTORED',
                order: restoredParkingOrder,
            });
        }

        // The partner who cancelled gets the park as a partner may see it:
        // the refund went to the booker's card, and its Stripe id is theirs.
        const forCaller = (o) => (cancelledByPartner && o ? accountLinks.orderForPartner(o) : o);
        res.status(200).json({
            success: true,
            message: 'Order cancelled successfully',
            order: forCaller(order),
            restoredParkingOrder: forCaller(restoredParkingOrder),
            refund:
                cancelledByPartner && refundResult
                    ? { amount: refundResult.amount, status: refundResult.status, error: refundResult.error }
                    : refundResult,
        });
    } catch (err) {
        console.error('Cancel order error:', err);
        res.status(500).json({
            success: false,
            message: err.message || 'Failed to cancel order',
        });
    }
};

// --- Valet cancellation -----------------------------------------------------
//
// A valet who has accepted an order can back out — but only after a cooldown
// to discourage accept-then-immediately-cancel gaming. Cooldown is the LATER of:
//   • 3 minutes after they accepted, OR
//   • 3 minutes after the order's pickUpTime (for scheduled orders)
//
// On valet cancel, the order is reset to `pending` and the assigned valet is
// cleared so other valets see it again. Customer is NOT refunded — they still
// want a valet, the platform is just re-broadcasting.
const VALET_CANCEL_COOLDOWN_MS = 3 * 60 * 1000;

exports.valetCancelOrder = async (req, res) => {
    const { orderId, valetId } = req.body;
    try {
        if (!orderId || !valetId) {
            return res.status(400).json({
                success: false,
                message: 'orderId and valetId are required',
            });
        }
        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        // Authz: only the currently assigned valet can valet-cancel
        if (!order.valet || String(order.valet) !== String(valetId)) {
            return res.status(403).json({
                success: false,
                message: 'You are not the assigned valet for this order',
            });
        }
        // Only cancellable from accepted state — once you've parked the car etc., you can't bail
        if (order.status !== 'accepted') {
            return res.status(400).json({
                success: false,
                message: `Cannot cancel an order that is ${order.status}. Once you've started servicing, contact support.`,
            });
        }
        // Cooldown: max(acceptedAt + 3min, pickUpTime + 3min)
        const now = Date.now();
        const acceptedAt = order.acceptedAt
            ? new Date(order.acceptedAt).getTime()
            : 0;
        const pickUpTime = order.pickUpTime
            ? new Date(order.pickUpTime).getTime()
            : 0;
        const cooldownEndsAt = Math.max(
            acceptedAt + VALET_CANCEL_COOLDOWN_MS,
            pickUpTime + VALET_CANCEL_COOLDOWN_MS
        );
        if (now < cooldownEndsAt) {
            const secondsLeft = Math.ceil((cooldownEndsAt - now) / 1000);
            return res.status(400).json({
                success: false,
                message: `Please wait ${secondsLeft}s before cancelling.`,
                cooldownEndsAt,
                secondsLeft,
            });
        }

        // Reset order to pending so it re-broadcasts to other valets
        order.status = 'pending';
        order.valet = undefined;
        order.acceptedAt = undefined;
        order.acceptanceLocation = undefined;
        order.pickupDistance = undefined;
        order.valetLocation = undefined;
        order.conversationId = undefined;
        await order.save();

        // Notify everyone — valets get the new pending broadcast, customer gets an update
        if (req.io) {
            req.io.emit('newOrder', order); // re-broadcast to valets
            await emitToHousehold(req.io, order.customer, 'orderUpdated', {
                type: 'VALET_RELEASED_ORDER',
                order,
            });
        }

        res.status(200).json({
            success: true,
            message: 'Order released. Other valets can now accept it.',
            order,
        });
    } catch (err) {
        console.error('Valet cancel error:', err);
        res.status(500).json({
            success: false,
            message: err.message || 'Failed to release order',
        });
    }
};

// --- Auto-cancel stale pending orders ---------------------------------------
//
// Background job (called from server.js setInterval every 60s). Finds orders
// stuck in `pending` for >30 min with no valet assigned, cancels them, and
// refunds the customer if they paid. Prevents the "stuck order" issue where
// abandoned orders pollute the valet pending feed forever.
const AUTO_CANCEL_STALE_AFTER_MS = 30 * 60 * 1000; // 30 minutes

exports.autoCancelStaleOrders = async (io) => {
    try {
        const cutoff = new Date(Date.now() - AUTO_CANCEL_STALE_AFTER_MS);
        const stale = await Order.find({
            status: 'pending',
            createdAt: { $lt: cutoff },
            $or: [
                // A scheduled order (auto-ASP books ~45 min ahead; "pick a
                // time" and away bookings too) isn't stale until its pickup
                // time has also been missed by 30 minutes. Don't cancel the
                // future...
                { pickUpTime: { $lt: cutoff } },
                // ...unless it was never paid for. That's an abandoned
                // checkout whatever date it claims, and leaving it pending
                // forever would litter the customer's list.
                { paymentStatus: { $ne: 'paid' } },
            ],
        });
        if (stale.length === 0) return { cancelled: 0 };

        let cancelledCount = 0;
        for (const order of stale) {
            try {
                // Refund if paid (best-effort)
                if (order.paymentStatus === 'paid' && order.awayMode && stripe) {
                    // Same reason cancelOrder walks the ledger: an away order
                    // can hold two charges — the $1 deposit at booking and the
                    // balance the valet's schedule triggered — and
                    // `paymentIntentId` keeps pointing at the deposit. A valet
                    // can accept an away job, save the sweep days (balance
                    // charged), then release it back to pending; if nobody else
                    // takes it, this job cancels it. Refunding the single
                    // intent would hand back the $1 and keep the ~$44 on a
                    // cancelled order until the customer noticed and complained.
                    try {
                        const owed =
                            order.awayPaidCents ?? order.totalAmount ?? 0;
                        const result = await refundAwayCharges(order, owed);
                        order.awayCharges = result.ledger;
                        if (!result.ledger.length && order.paymentIntentId) {
                            // An away order from before the ledger existed has
                            // nothing to walk. Don't let the customer fall
                            // through with no refund at all — give the one
                            // intent we know about back in full, exactly as
                            // this job always did.
                            await stripe.refunds.create({
                                payment_intent: order.paymentIntentId,
                                reason: 'requested_by_customer',
                            });
                            console.log(
                                'Auto-refunded stale legacy away order',
                                order._id.toString()
                            );
                        } else {
                            if (result.shortfallCents > 0) {
                                console.error(
                                    'Auto-cancel away refund short by',
                                    result.shortfallCents,
                                    'cents on order',
                                    order._id.toString()
                                );
                            }
                            console.log(
                                'Auto-refunded stale away order',
                                order._id.toString(),
                                result.refundedCents
                            );
                        }
                    } catch (refundErr) {
                        console.error(
                            'Auto-refund failed for stale away order',
                            order._id.toString(),
                            refundErr.message
                        );
                    }
                } else if (
                    order.paymentStatus === 'paid' &&
                    order.paymentIntentId &&
                    stripe
                ) {
                    try {
                        await stripe.refunds.create({
                            payment_intent: order.paymentIntentId,
                            reason: 'requested_by_customer',
                        });
                        console.log(
                            'Auto-refunded stale order',
                            order._id.toString()
                        );
                    } catch (refundErr) {
                        console.error(
                            'Auto-refund failed for stale order',
                            order._id.toString(),
                            refundErr.message
                        );
                    }
                }
                order.status = 'cancelled';
                await order.save();
                cancelledCount++;
                await giftBalance.giveBack(order, undefined, 'auto-cancel');

                // If a retrieval order auto-cancels, recover the linked parking
                // order so the customer / front desk can ask again. We marked
                // the parking 'completed' when retrieval was requested (for
                // Enterprise) — undo that and clear the link.
                const restoredParkingOrder =
                    await restoreParkingAfterRetrievalCancel(order);

                // Notify listeners so any open valet/customer screens drop the order
                if (io) {
                    const payload = { type: 'ORDER_CANCELLED', order };
                    io.emit('orderUpdated', payload);
                    await emitToHousehold(io, order.customer, 'orderUpdated', payload);
                    if (restoredParkingOrder) {
                        await emitToHousehold(io, order.customer, 'orderUpdated', {
                            type: 'RETRIEVAL_CANCELLED_PARK_RESTORED',
                            order: restoredParkingOrder,
                        });
                    }
                }
            } catch (e) {
                console.error(
                    'Auto-cancel error for order',
                    order._id.toString(),
                    e.message
                );
            }
        }
        if (cancelledCount > 0) {
            console.log(
                `Auto-cancelled ${cancelledCount} stale pending order(s) older than 30min`
            );
        }
        return { cancelled: cancelledCount };
    } catch (err) {
        console.error('autoCancelStaleOrders job error:', err.message);
        return { cancelled: 0, error: err.message };
    }
};

/**
 * POST /api/order/:orderId/key-dropoff
 * Body: { lat, lng, streetAddress, valetId }
 *
 * Captures where the valet physically took possession of the keys at
 * order start. The retrieval flow defaults its pickup pin to this
 * coordinate so customers/doormen don't have to re-enter the address.
 *
 * Idempotent — re-recording overwrites. Caller should fire this once
 * the collect-keys OTP verifies in chat.
 */
/**
 * POST /api/order/:orderId/key-return/request
 * Valet hits this after physically arriving back at the front desk
 * (or right after pressing "End parking" on park-and-hold orders).
 * Flips order to `keys-returning` and pushes the enterprise account to
 * generate an OTP.
 */
exports.requestKeyReturn = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { valetId } = req.body;

        // `customer`, not `user` — the Order schema has no `user` path, and
        // Mongoose's strictPopulate throws before a single line of the logic
        // below runs, so every valet who tapped "return the keys" on an
        // enterprise park-and-hold got a 500 and no way to close the job.
        const order = await Order.findById(orderId).populate('customer');
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        const orderValetId = order.valet?._id?.toString() || order.valet?.toString();
        if (!orderValetId || orderValetId !== valetId) {
            return res.status(403).json({
                success: false,
                message: 'Only the assigned valet may request key return.',
            });
        }
        if (!['parked'].includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Order must be parked to start key return (was ${order.status}).`,
            });
        }

        order.status = 'keys-returning';
        order.keyReturn = order.keyReturn || {};
        // Reset OTP state in case this is a re-request after expiry
        order.keyReturn.otp = undefined;
        order.keyReturn.otpGeneratedAt = undefined;
        order.keyReturn.otpExpiresAt = undefined;
        order.keyReturn.otpAttempts = 0;
        await order.save();

        // Push the enterprise/front-desk account that owns this order to
        // generate the OTP from their app. `customer` is the order creator —
        // the enterprise account holder on an enterprise order.
        if (order.customer?.firebaseUid) {
            try {
                const { sendPushNotification } = require('./notificationController');
                await sendPushNotification(
                    order.customer.firebaseUid,
                    'Keys returning',
                    'Driver is returning keys — open the order to share the pickup code.',
                    {
                        type: 'KEY_RETURN_REQUESTED',
                        orderId: order._id.toString(),
                    }
                );
            } catch (pushErr) {
                console.warn(
                    `key-return push to front desk failed: ${pushErr.message}`
                );
            }
        }

        return res.json({ success: true, status: order.status });
    } catch (err) {
        console.error('requestKeyReturn error:', err);
        return res.status(500).json({
            success: false,
            message: err.message || 'Failed to start key return.',
        });
    }
};

/**
 * POST /api/order/:orderId/key-return/generate-otp
 * Front-desk / enterprise account generates the OTP. Returns the plain
 * 4-digit code to the caller. The valet never sees it via the API —
 * they receive it from the human across the counter.
 *
 * Body: { generatedById }  (the user generating, usually the order's
 * enterprise account holder; not strictly enforced — any authenticated
 * user can in principle hit this, but we record who).
 */
exports.generateKeyReturnOtp = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { generatedById } = req.body || {};

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        if (order.status !== 'keys-returning') {
            return res.status(400).json({
                success: false,
                message: `Order is not in key-return state (was ${order.status}).`,
            });
        }

        const otp = String(Math.floor(1000 + Math.random() * 9000));
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 15 * 60 * 1000); // 15 min

        order.keyReturn = order.keyReturn || {};
        order.keyReturn.otp = otp;
        order.keyReturn.otpGeneratedAt = now;
        order.keyReturn.otpExpiresAt = expiresAt;
        order.keyReturn.otpAttempts = 0;
        if (generatedById) order.keyReturn.generatedBy = generatedById;
        await order.save();

        return res.json({
            success: true,
            otp,
            expiresAt,
        });
    } catch (err) {
        console.error('generateKeyReturnOtp error:', err);
        return res.status(500).json({
            success: false,
            message: err.message || 'Failed to generate OTP.',
        });
    }
};

/**
 * POST /api/order/:orderId/key-return/verify-otp
 * Valet submits the OTP the front desk just shared. If it matches and
 * isn't expired, order → `completed` and the key handoff is recorded.
 *
 * Body: { valetId, otp }
 */
exports.verifyKeyReturnOtp = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { valetId, otp } = req.body || {};

        if (!otp || typeof otp !== 'string') {
            return res.status(400).json({
                success: false,
                message: 'OTP is required.',
            });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        const orderValetId = order.valet?._id?.toString() || order.valet?.toString();
        if (!orderValetId || orderValetId !== valetId) {
            return res.status(403).json({
                success: false,
                message: 'Only the assigned valet may verify key return.',
            });
        }
        if (order.status !== 'keys-returning') {
            return res.status(400).json({
                success: false,
                message: `Order is not in key-return state (was ${order.status}).`,
            });
        }
        if (!order.keyReturn?.otp) {
            return res.status(400).json({
                success: false,
                message: 'No OTP has been generated yet — ask the front desk to generate one.',
            });
        }
        if (order.keyReturn.otpExpiresAt && order.keyReturn.otpExpiresAt < new Date()) {
            return res.status(400).json({
                success: false,
                message: 'OTP expired. Ask the front desk to generate a new one.',
            });
        }
        if ((order.keyReturn.otpAttempts || 0) >= 5) {
            return res.status(400).json({
                success: false,
                message: 'Too many incorrect attempts. Ask the front desk for a new OTP.',
            });
        }

        if (order.keyReturn.otp !== otp.trim()) {
            order.keyReturn.otpAttempts = (order.keyReturn.otpAttempts || 0) + 1;
            await order.save();
            return res.status(400).json({
                success: false,
                message: 'OTP did not match.',
                attemptsRemaining: 5 - order.keyReturn.otpAttempts,
            });
        }

        order.status = 'completed';
        order.keyReturn.completedAt = new Date();
        order.keyReturn.verifiedBy = valetId;
        await curbCustody.closeSafely({ orderId: order._id, reason: 'enterprise_key_return' });
        // Clear the OTP so it's no longer usable
        order.keyReturn.otp = undefined;
        await order.save();

        return res.json({
            success: true,
            status: order.status,
            completedAt: order.keyReturn.completedAt,
        });
    } catch (err) {
        console.error('verifyKeyReturnOtp error:', err);
        return res.status(500).json({
            success: false,
            message: err.message || 'Failed to verify OTP.',
        });
    }
};

exports.recordKeyDropoff = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { lat, lng, streetAddress, valetId } = req.body;

        if (
            !orderId ||
            !valetId ||
            typeof lat !== 'number' ||
            typeof lng !== 'number'
        ) {
            return res.status(400).json({
                success: false,
                message: 'orderId, valetId, lat, and lng are required.',
            });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        const orderValetId = order.valet?._id?.toString() || order.valet?.toString();
        if (orderValetId && orderValetId !== valetId) {
            return res.status(403).json({
                success: false,
                message: 'Only the assigned valet on this order may record the key-drop-off.',
            });
        }

        order.keyDropoffLocation = {
            lat,
            lng,
            streetAddress: streetAddress || '',
            recordedAt: new Date(),
        };
        await order.save();

        return res.json({
            success: true,
            keyDropoffLocation: order.keyDropoffLocation,
        });
    } catch (err) {
        console.error('recordKeyDropoff error:', err);
        return res.status(500).json({
            success: false,
            message: err.message || 'Failed to record key drop-off location.',
        });
    }
};

//


// --- Park & Retrieve: cancel only the prepaid return trip -------------------
//
// A Park & Retrieve order is ONE document. The customer pays $13 up front:
// $10 buys the park, $3 buys the trip back. Until they ask for the car, that
// $3 is unspent money — the parking valet was already credited
// (totalAmount - $3) x 70% the moment they finished parking, and a retrieval
// valet is only ever credited when a retrieval order of their own reaches
// 'completed'. So calling the return off refunds cleanly: nobody has to give
// anything back.
//
// The refund is PARTIAL and is issued against this order's own PaymentIntent —
// a linked retrieval order never has one of its own (createRetrievalOrder
// writes it isFreeService with totalAmount 300 purely so the retrieval valet's
// 70% can be computed later).
//
// What this deliberately does NOT touch: totalAmount, serviceType,
// paymentStatus. Both clients subtract the retrieval portion from a
// park-and-hold total to print the parking receipt and to size tip presets, and
// iOS drops the keys-held ticket from home the moment paymentStatus stops being
// 'paid'. The refund lives in its own field instead.
//
// The order does move from 'parked' to 'completed'. That is what ends the
// parking-reminder pushes (services/parkingAlerts.js only looks at 'parked'),
// and it is why the client has to tell the customer they'll stop hearing about
// the car before they tap.
exports.cancelRetrievalLeg = async (req, res) => {
    const { orderId } = req.params;
    const { userId } = req.body || {};
    try {
        if (!orderId || !userId) {
            return res.status(400).json({
                success: false,
                message: 'orderId and userId are required',
            });
        }

        const order = await Order.findById(orderId);
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        // Same authz as cancelOrder: the customer on the order, by id, or their
        // linked partner (ownership gate, widened for the pair). The partial
        // refund still goes to the booker's own charge, off the order.
        const changedByPartner =
            String(order.customer) !== String(userId) &&
            (await isPartnerOfBooker(userId, order.customer));
        if (String(order.customer) !== String(userId) && !changedByPartner) {
            return res.status(403).json({
                success: false,
                message: 'You can only change your own orders',
            });
        }

        if (order.orderType !== 'parking' || order.serviceType !== 'park-and-hold') {
            return res.status(400).json({
                success: false,
                message: "This order doesn't include a return trip.",
            });
        }

        // An ASP move is priced as one flat service, not two legs.
        if (order.aspMode) {
            return res.status(400).json({
                success: false,
                message: "A street-cleaning move can't drop its return trip.",
            });
        }

        if (order.retrievalCancelled) {
            return res.status(400).json({
                success: false,
                message: 'The return trip was already cancelled.',
            });
        }

        // Only once the car is actually parked. Before that the whole order is
        // still cancellable through /cancelOrder for the full amount.
        const cancellableFrom = ['parked'];
        if (!cancellableFrom.includes(order.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot cancel the return trip on an order that is ${order.status}`,
            });
        }

        // ...and only once the VALET has closed the park out. Between parking
        // the car and walking the keys back they are still working the job, and
        // finishing this leg moves the order to 'completed' — which takes it off
        // their screen mid-task and leaves nobody able to move it. Same shape as
        // the lockout on 2026-08-11. Until they close out, the customer's route
        // is /cancelOrder, which refunds the whole thing.
        if (!order.parkClosedAt) {
            return res.status(400).json({
                success: false,
                code: 'PARK_NOT_CLOSED',
                message:
                    'Your valet is still finishing up. You can do this once they have handed your keys back.',
            });
        }

        // If the car was already requested back, the return can only be called
        // off while the valet still hasn't taken the keys.
        let liveRetrieval = null;
        if (order.linkedOrderId) {
            const child = await Order.findById(order.linkedOrderId);
            if (child && child.status === 'completed') {
                return res.status(400).json({
                    success: false,
                    message: 'Your car has already been brought back.',
                });
            }
            if (child && child.status !== 'cancelled') {
                const keysCollected = !!(child.otpVerifiedTimes && child.otpVerifiedTimes.returnKey);
                if (keysCollected || !['pending', 'accepted'].includes(child.status)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Your car is already on its way back — call your valet if you need to stop it.',
                    });
                }
                liveRetrieval = child;
            }
        }

        // What the return leg is worth. Prices are dashboard-editable, so read
        // the live config rather than trusting the $3 hardcoded in the create
        // path, and never refund into the parking half: a legacy $10
        // park-and-hold order never paid for a return, so it gets nothing back.
        let portionCents = 300;
        let parkingCents = null;
        try {
            const PricingConfig = require('../models/PricingConfig');
            const cfg = await PricingConfig.getSingleton();
            const spread = Math.round(Number(cfg.parkAndRetrieveCents) - Number(cfg.parkingCents));
            if (Number.isFinite(spread) && spread > 0) {
                portionCents = spread;
            }
            const park = Math.round(Number(cfg.parkingCents));
            if (Number.isFinite(park) && park >= 0) {
                parkingCents = park;
            }
        } catch (cfgErr) {
            console.error('cancelRetrievalLeg: pricing config unavailable, using $3 -', cfgErr.message);
        }

        const total = Number(order.totalAmount) || 0;
        const headroom = parkingCents === null ? total : Math.max(0, total - parkingCents);
        const refundCents = Math.max(0, Math.min(portionCents, headroom));
        console.log(
            'cancelRetrievalLeg:', String(order._id),
            'total', total, 'portion', portionCents, 'headroom', headroom, 'refund', refundCents
        );

        // Claim the cancellation before touching Stripe, so a double-tap can't
        // issue two refunds. Nothing else in this codebase records a refund, so
        // this flag IS the idempotency guard.
        const claimed = await Order.findOneAndUpdate(
            { _id: order._id, retrievalCancelled: { $ne: true } },
            { $set: { retrievalCancelled: true, retrievalCancelledAt: new Date() } },
            { new: true }
        );
        if (!claimed) {
            return res.status(400).json({
                success: false,
                message: 'The return trip was already cancelled.',
            });
        }

        let refundInfo = { amountCents: 0, status: 'not_applicable' };
        // Card first: the card gets back up to what it paid, and the rest of
        // the return trip goes back to the gift balance that paid for it.
        const cardRefundCents = Math.min(refundCents, Math.max(0, total - (order.giftPaidCents || 0)));
        const giftBackCents = refundCents - cardRefundCents;
        const chargeable =
            cardRefundCents > 0 &&
            !order.isFreeService &&
            order.paymentStatus === 'paid' &&
            !!order.paymentIntentId &&
            !!stripe;

        if (chargeable) {
            try {
                const refund = await stripe.refunds.create({
                    payment_intent: order.paymentIntentId,
                    amount: cardRefundCents,
                    reason: 'requested_by_customer',
                    metadata: { orderId: String(order._id), leg: 'retrieval' },
                });
                refundInfo = {
                    amountCents: refund.amount,
                    refundId: refund.id,
                    status: refund.status,
                    refundedAt: new Date(),
                };
                console.log('Retrieval leg refunded:', String(order._id), '->', refund.id, refund.amount);
            } catch (refundErr) {
                // Unlike cancelOrder, a failed refund here is fatal: the whole
                // point of the action is the money. Put the order back exactly
                // as it was and let the customer try again.
                console.error('cancelRetrievalLeg refund failed:', String(order._id), refundErr.message);
                await Order.findByIdAndUpdate(order._id, {
                    $set: { retrievalCancelled: false },
                    $unset: { retrievalCancelledAt: '' },
                });
                return res.status(502).json({
                    success: false,
                    message: "We couldn't refund the return trip, so nothing was changed. Try again in a moment.",
                });
            }
        }
        if (giftBackCents > 0) {
            const back = await giftBalance.giveBack(order, giftBackCents, 'retrieval-leg');
            if (back > 0) {
                refundInfo = {
                    ...refundInfo,
                    amountCents: (refundInfo.amountCents || 0) + back,
                    giftCents: back,
                    status: refundInfo.status === 'not_applicable' ? 'succeeded' : refundInfo.status,
                };
            }
        }

        // Stand down a retrieval that was already requested. No valet has been
        // credited for it — that only happens at 'completed' — so cancelling it
        // costs nobody anything.
        if (liveRetrieval) {
            try {
                liveRetrieval.status = 'cancelled';
                if (changedByPartner) liveRetrieval.actedBy = userId;
                await liveRetrieval.save();
                if (req.io) {
                    const standDown = { type: 'ORDER_CANCELLED', order: liveRetrieval };
                    req.io.emit('orderUpdated', standDown);
                    await emitToHousehold(req.io, liveRetrieval.customer, 'orderUpdated', standDown);
                    if (liveRetrieval.valet) {
                        req.io.to(String(liveRetrieval.valet)).emit('orderUpdated', standDown);
                    }
                }
            } catch (childErr) {
                console.error('cancelRetrievalLeg: failed to stand down retrieval', childErr.message);
            }
        }

        // The parking half is done and paid for, so the order closes. The
        // linkedOrderId is kept as a record of the retrieval that was called
        // off; 'completed' already keeps the ASP cron and the alert service
        // away from this order.
        const finished = await Order.findByIdAndUpdate(
            order._id,
            {
                $set: {
                    status: 'completed',
                    retrievalRefund: refundInfo,
                    // Audit only: the booker's partner called the return off.
                    ...(changedByPartner ? { actedBy: userId } : {}),
                },
            },
            { new: true }
        );

        if (req.io) {
            const payload = { ...finished.toObject(), type: 'RETRIEVAL_CANCELLED' };
            await emitToHousehold(req.io, finished.customer, 'orderUpdated', payload);
            if (finished.valet) {
                req.io.to(String(finished.valet)).emit('orderUpdated', payload);
            }
        }

        return res.status(200).json({
            success: true,
            message: refundInfo.amountCents
                ? 'Return trip cancelled and refunded.'
                : 'Return trip cancelled.',
            // A partner gets the park as a partner may see it; the refund
            // went to the booker's card and its Stripe id is theirs.
            order: changedByPartner ? accountLinks.orderForPartner(finished) : finished,
            refund: changedByPartner
                ? { amountCents: refundInfo.amountCents, status: refundInfo.status, refundedAt: refundInfo.refundedAt }
                : refundInfo,
        });
    } catch (err) {
        console.error('cancelRetrievalLeg error:', err);
        return res.status(500).json({
            success: false,
            message: err.message || 'Failed to cancel the return trip',
        });
    }
};
