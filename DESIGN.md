# System Design: 500-Seat Event Hold & Confirmation Service

## 1. Overview & Invariants
At **10:00 AM**, an event opens **500 seats** to a high-concurrency crowd. Every operation must preserve three non-negotiable invariants:

1. **No Overselling:** At most 500 seats can ever be `held` or `confirmed` at any point in time.
2. **One Seat Per Person:** A `userId` may hold or own at most one seat.
3. **5-Minute Hold TTL:** Holding a seat creates a **5-minute (300s)** payment session. Failed payments keep the hold active for retries within the 5-minute window; unconfirmed holds are released automatically once 5 minutes elapse.

---

## 2. System Architecture

```text
+-------------------+        HTTP / JSON       +----------------------------------+
|   Client / UI     | -----------------------> |  API Layer (src/server.js)       |
| (public/index.html| <----------------------- |  GET  /health, /seats            |
|  or curl / tests) |                          |  POST /holds, /confirm           |
+-------------------+                          +----------------+-----------------+
                                                                |
                                                                v
                                               +----------------------------------+
                                               |  Domain Service                  |
                                               |  (src/seatHoldService.js)        |
                                               |  - Lazy expiry reclamation       |
                                               |  - 1-seat-per-user guard         |
                                               |  - Session & payment state rules |
                                               +----------------+-----------------+
                                                                |
                                                                v
                                               +----------------------------------+
                                               |  In-Memory Store (HashMaps)      |
                                               |  - seats:    Map<seatId, Seat>   |
                                               |  - userSeat: Map<userId, seatId> |
                                               |  - sessions: Map<sessionId, Sess>|
                                               +----------------------------------+
```

### Component Responsibilities
| Component | File | Responsibility |
| --- | --- | --- |
| **HTTP Server** | `src/server.js` | Stateless request parsing, status codes (`201`, `200`, `402`, `409`, `410`), static UI serving |
| **Domain Service** | `src/seatHoldService.js` | Hold allocation, 5-min TTL enforcement via injectable `clock`, payment retry & confirmation |
| **In-Memory Store** | `Map` instances | O(1) lookups and atomic single-threaded state transitions (zero external DB dependencies) |

---

## 3. Data Model & State Transitions

### Data Structures
- **`seats` (`Map<number, Seat>`)**: Pre-seeded with `seatId` `1..500`.
  - `{ seatId, status: 'available' | 'held' | 'confirmed', userId, sessionId, expiresAt, confirmedAt }`
- **`userSeat` (`Map<string, number>`)**: Maps `userId -> seatId` to enforce **one seat per person** in O(1).
- **`sessions` (`Map<string, Session>`)**: Maps `sessionId (UUID) -> { sessionId, userId, seatId, expiresAt }` for active 5-minute holds.

### Seat Lifecycle State Machine

```text
                  holdSeat(userId)
  [available] ------------------------> [held]  (sessionId created, expiresAt = now + 5m)
       ^                                  |  \
       |                                  |   \  payAndConfirm(..., paymentSuccess=false)
       |     5 min elapsed                |    +---> stays [held] (retry allowed until TTL)
       +----------------------------------+
     (reclaimed lazily on next call)      |
                                          |  payAndConfirm(..., paymentSuccess=true)
                                          v
                                     [confirmed] (final; session removed)
```

---

## 4. Step-by-Step Request Lifecycle

### Step 1: Hold a Seat (`POST /holds`)
1. **Reclaim expired holds:** Scan `sessions`; for any session where `expiresAt <= now`, reset the seat to `available`, remove `userId` from `userSeat`, and delete the session.
2. **Enforce 1-seat-per-person:** Check `userSeat.has(userId)`. If present, return `409 Conflict` (`USER_ALREADY_HAS_SEAT`).
3. **Allocate seat:** Find the first `available` seat (`1..500`). If none exist, return `409 Conflict` (`SOLD_OUT`).
4. **Create hold session:** Generate a UUID `sessionId`, set `expiresAt = now + 300_000`, mark the seat `held`, and record entries in `userSeat` and `sessions`. Return `201 Created` with `{ seatId, userId, sessionId, expiresAt }`.

### Step 2: Payment Attempt & Retry (`POST /confirm`)
1. **Reclaim expired holds:** Run expiry check first so expired sessions cannot be confirmed.
2. **Validate session:** Look up `sessionId` in `sessions` and verify `session.userId === userId`.
   - If already confirmed with the same `sessionId`, return `200 OK` (**idempotent retry**).
   - If missing or expired, return `410 Gone` (`SESSION_EXPIRED_OR_INVALID`).
3. **Evaluate payment:**
   - If `paymentSuccess === false`: Return `402 Payment Required` (`PAYMENT_FAILED`). The hold and `expiresAt` remain intact so the user can retry until the 5-minute timer expires.
   - If `paymentSuccess === true`: Transition seat to `confirmed`, clear `expiresAt`, record `confirmedAt`, delete the session from `sessions`, and return `200 OK`.

### Sequence Diagram

```text
User                  HTTP API                SeatHoldService             HashMaps
 |                       |                           |                       |
 |--- POST /holds ------>|--- holdSeat(userId) ----->|                       |
 |                       |                           |-- 1. reclaimExpired ->|
 |                       |                           |-- 2. check userSeat ->|
 |                       |                           |-- 3. claim seat ----->|
 |<-- 201 {sessionId} ---|<--------------------------|                       |
 |                       |                           |                       |
 |--- POST /confirm ---->|--- payAndConfirm(...) --->|                       |
 |  (paymentSuccess=false)                           |-- 1. reclaimExpired ->|
 |<-- 402 Retry ---------|<-- PaymentFailedError ----|-- 2. keep hold ------>|
 |                       |                           |                       |
 |--- POST /confirm ---->|--- payAndConfirm(...) --->|                       |
 |  (paymentSuccess=true)                            |-- 1. reclaimExpired ->|
 |<-- 200 Confirmed -----|<-- confirmed -------------|-- 2. mark confirmed ->|
```

---

## 5. Key Trade-off: Decision I Was Least Sure About
- **Decision:** Using an **in-memory `Map` store with lazy expiry** instead of **Redis + Postgres with a background sweeper**.
- **Rationale:** Keeps the solution zero-dependency, single-command runnable (`npm test`), and free of race conditions because Node.js executes each synchronous `holdSeat` / `payAndConfirm` turn atomically on a single thread.
- **What I Would Do Instead in Production:** In-memory state is lost on restart and cannot scale across multiple instances. In production, I would store active holds in **Redis** using an atomic Lua script with native key TTL (`EX 300`) so expired holds are evicted automatically without scanning, and persist confirmed bookings in **Postgres** (`SELECT ... FOR UPDATE SKIP LOCKED` + `UNIQUE(user_id)`).

---

## 6. Scaling to 10x the Crowd (Cloud & Production Architecture)
At 10x traffic (50,000+ concurrent users competing for 500 seats at 10:00 AM):

1. **Edge Traffic Shaping:** Place a CDN / API Gateway rate limiter and a **Virtual Waiting Room** at the edge to absorb the 10:00 AM spike and shed excess requests before they hit application compute or the datastore.
2. **Stateless Auto-Scaling Compute:** Run containerized service instances (Cloud Run / ECS / Kubernetes) behind a load balancer, moving all state out of process memory into **Redis** (hot hold path) and **Postgres** (durable confirmations).
3. **Read Caching & Observability:** Serve `GET /seats` from a 1–2s cached counter, and monitor `p99` hold latency, `409`/`429` rates, hold-to-confirm conversion, and expired-hold counts.

---

## 7. Verification
Run the full test suite (single user + payment retry, 1-seat-per-person, 5-minute expiry, and 700-request concurrent rush) with one command:

```bash
npm test
```
