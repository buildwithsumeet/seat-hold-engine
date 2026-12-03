import test from "node:test";
import assert from "node:assert/strict";
import {
  InvalidOrExpiredSessionError,
  PaymentFailedError,
  SeatHoldService,
  SoldOutError,
  UserAlreadyHasSeatError,
} from "../src/seatHoldService.js";
import { createServer } from "../src/server.js";

function makeFakeClock(start = 1_000_000) {
  let now = start;
  const clock = () => now;
  clock.advance = (ms) => {
    now += ms;
  };
  return clock;
}

test("single user holds a seat, retries failed payment, and confirms within 5 minutes", () => {
  const clock = makeFakeClock();
  const svc = new SeatHoldService({ totalSeats: 500, clock });

  const hold = svc.holdSeat("alice");
  assert.equal(hold.seatId, 1);
  assert.equal(hold.userId, "alice");
  assert.ok(hold.sessionId);
  assert.deepEqual(svc.getSummary(), {
    total: 500,
    available: 499,
    held: 1,
    confirmed: 0,
  });

  // Payment fails at +60s -> hold stays active so Alice can retry
  clock.advance(60_000);
  assert.throws(
    () => svc.payAndConfirm("alice", hold.sessionId, { paymentSuccess: false }),
    PaymentFailedError
  );
  assert.equal(svc.getSummary().held, 1);

  // Payment succeeds at +120s -> seat is confirmed
  clock.advance(60_000);
  const confirmed = svc.payAndConfirm("alice", hold.sessionId, { paymentSuccess: true });
  assert.equal(confirmed.seatId, 1);
  assert.deepEqual(svc.getSummary(), {
    total: 500,
    available: 499,
    held: 0,
    confirmed: 1,
  });
});

test("enforces one seat per person while held and after confirmation", () => {
  const svc = new SeatHoldService({ totalSeats: 500 });
  const hold = svc.holdSeat("bob");

  assert.throws(() => svc.holdSeat("bob"), UserAlreadyHasSeatError);

  svc.payAndConfirm("bob", hold.sessionId, { paymentSuccess: true });
  assert.throws(() => svc.holdSeat("bob"), UserAlreadyHasSeatError);
});

test("releases seat after 5-minute expiry so another user can claim it", () => {
  const clock = makeFakeClock();
  const svc = new SeatHoldService({
    totalSeats: 1,
    holdTtlMs: 5 * 60 * 1000,
    clock,
  });

  const holdA = svc.holdSeat("alice");
  assert.throws(() => svc.holdSeat("bob"), SoldOutError);

  // Advance exactly 5 minutes -> Alice's session expires
  clock.advance(5 * 60 * 1000);

  assert.throws(
    () => svc.payAndConfirm("alice", holdA.sessionId, { paymentSuccess: true }),
    InvalidOrExpiredSessionError
  );

  // Bob can now hold and confirm the released seat
  const holdB = svc.holdSeat("bob");
  assert.equal(holdB.seatId, holdA.seatId);
  const confirmedB = svc.payAndConfirm("bob", holdB.sessionId, { paymentSuccess: true });
  assert.equal(confirmedB.userId, "bob");
});

test("concurrent crowd rush: 700 requests for 500 seats — no double-sell, max 1 seat per user", async () => {
  const svc = new SeatHoldService({ totalSeats: 500 });

  // 600 unique users + 100 duplicate requests from the first 100 users
  const userIds = [
    ...Array.from({ length: 600 }, (_, i) => `user-${i}`),
    ...Array.from({ length: 100 }, (_, i) => `user-${i}`),
  ];

  const attemptHoldAndPay = async (userId) => {
    await Promise.resolve();
    try {
      const hold = svc.holdSeat(userId);
      return svc.payAndConfirm(userId, hold.sessionId, { paymentSuccess: true });
    } catch (err) {
      if (err instanceof SoldOutError || err instanceof UserAlreadyHasSeatError) {
        return null;
      }
      throw err;
    }
  };

  const results = (await Promise.all(userIds.map(attemptHoldAndPay))).filter(Boolean);

  assert.equal(results.length, 500);
  assert.equal(new Set(results.map((r) => r.userId)).size, 500);
  assert.equal(new Set(results.map((r) => r.seatId)).size, 500);
  assert.deepEqual(svc.getSummary(), {
    total: 500,
    available: 0,
    held: 0,
    confirmed: 500,
  });
});
