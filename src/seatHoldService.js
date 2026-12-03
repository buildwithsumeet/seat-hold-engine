import crypto from "node:crypto";

export class SeatHoldError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.status = status;
  }
}

export class UserAlreadyHasSeatError extends SeatHoldError {
  constructor(userId, seatId, status) {
    super(
      `User '${userId}' already has seat ${seatId} (${status}).`,
      "USER_ALREADY_HAS_SEAT",
      409
    );
  }
}

export class SoldOutError extends SeatHoldError {
  constructor() {
    super("All seats are currently held or confirmed.", "SOLD_OUT", 409);
  }
}

export class InvalidOrExpiredSessionError extends SeatHoldError {
  constructor(message = "Session is invalid or has expired.") {
    super(message, "SESSION_EXPIRED_OR_INVALID", 410);
  }
}

export class PaymentFailedError extends SeatHoldError {
  constructor(expiresAt) {
    super(
      "Payment failed. Your seat hold remains active until the 5-minute window expires; please retry.",
      "PAYMENT_FAILED",
      402
    );
    this.expiresAt = expiresAt;
  }
}

/**
 * In-memory Seat Hold Service backed by HashMaps (Map).
 *
 * Invariants:
 *  1. One seat per person (enforced via `userSeat` Map).
 *  2. 5-minute (300,000 ms) hold TTL; unconfirmed holds are released on expiry.
 *  3. No seat is ever held or confirmed by two users simultaneously.
 */
export class SeatHoldService {
  constructor({
    totalSeats = 500,
    holdTtlMs = 5 * 60 * 1000,
    clock = () => Date.now(),
  } = {}) {
    this.totalSeats = totalSeats;
    this.holdTtlMs = holdTtlMs;
    this.clock = clock;

    // HashMap 1: seatId (1..500) -> { seatId, status, userId, sessionId, expiresAt, confirmedAt }
    this.seats = new Map();
    for (let seatId = 1; seatId <= totalSeats; seatId++) {
      this.seats.set(seatId, {
        seatId,
        status: "available",
        userId: null,
        sessionId: null,
        expiresAt: null,
        confirmedAt: null,
      });
    }

    // HashMap 2: userId -> seatId (enforces one seat per person)
    this.userSeat = new Map();

    // HashMap 3: sessionId -> { sessionId, userId, seatId, expiresAt }
    this.sessions = new Map();
  }

  /**
   * Lazily release any held seats whose 5-minute TTL has elapsed.
   */
  _reclaimExpired(now) {
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) {
        const seat = this.seats.get(session.seatId);
        if (seat && seat.status === "held" && seat.sessionId === sessionId) {
          seat.status = "available";
          seat.userId = null;
          seat.sessionId = null;
          seat.expiresAt = null;
          this.userSeat.delete(session.userId);
        }
        this.sessions.delete(sessionId);
      }
    }
  }

  /**
   * Step 1: User clicks to hold a seat -> creates a 5-minute session linked to userId + seatId.
   */
  holdSeat(userId) {
    if (!userId || typeof userId !== "string" || !userId.trim()) {
      throw new SeatHoldError("userId must be a non-empty string.", "INVALID_USER", 400);
    }

    const now = this.clock();
    this._reclaimExpired(now);

    if (this.userSeat.has(userId)) {
      const existingSeatId = this.userSeat.get(userId);
      const existingSeat = this.seats.get(existingSeatId);
      throw new UserAlreadyHasSeatError(userId, existingSeatId, existingSeat.status);
    }

    let targetSeat = null;
    for (const seat of this.seats.values()) {
      if (seat.status === "available") {
        targetSeat = seat;
        break;
      }
    }

    if (!targetSeat) {
      throw new SoldOutError();
    }

    const sessionId = crypto.randomUUID();
    const expiresAt = now + this.holdTtlMs;

    targetSeat.status = "held";
    targetSeat.userId = userId;
    targetSeat.sessionId = sessionId;
    targetSeat.expiresAt = expiresAt;

    this.userSeat.set(userId, targetSeat.seatId);
    this.sessions.set(sessionId, {
      sessionId,
      userId,
      seatId: targetSeat.seatId,
      expiresAt,
    });

    return {
      seatId: targetSeat.seatId,
      userId,
      sessionId,
      expiresAt,
    };
  }

  /**
   * Step 2: User pays using (userId, sessionId).
   * - If within 5 minutes and paymentSuccess === true -> confirm seat.
   * - If within 5 minutes and paymentSuccess === false -> keep hold so user can retry.
   * - If 5 minutes have elapsed -> release seat and reject.
   */
  payAndConfirm(userId, sessionId, { paymentSuccess = true } = {}) {
    if (!userId || !sessionId) {
      throw new InvalidOrExpiredSessionError("userId and sessionId are required.");
    }

    const now = this.clock();
    this._reclaimExpired(now);

    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      // Check if already confirmed (idempotent retry)
      const existingSeatId = this.userSeat.get(userId);
      if (existingSeatId !== undefined) {
        const seat = this.seats.get(existingSeatId);
        if (seat.status === "confirmed" && seat.sessionId === sessionId) {
          return {
            seatId: seat.seatId,
            userId,
            sessionId,
            confirmedAt: seat.confirmedAt,
          };
        }
      }
      throw new InvalidOrExpiredSessionError();
    }

    if (!paymentSuccess) {
      throw new PaymentFailedError(session.expiresAt);
    }

    const seat = this.seats.get(session.seatId);
    seat.status = "confirmed";
    seat.expiresAt = null;
    seat.confirmedAt = now;

    this.sessions.delete(sessionId);

    return {
      seatId: seat.seatId,
      userId,
      sessionId,
      confirmedAt: now,
    };
  }

  getSummary() {
    this._reclaimExpired(this.clock());
    let available = 0;
    let held = 0;
    let confirmed = 0;

    for (const seat of this.seats.values()) {
      if (seat.status === "available") available++;
      else if (seat.status === "held") held++;
      else if (seat.status === "confirmed") confirmed++;
    }

    return {
      total: this.totalSeats,
      available,
      held,
      confirmed,
    };
  }
}
