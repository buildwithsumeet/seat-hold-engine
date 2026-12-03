# Seat Hold System Design

## Problem Statement
At **10:00 AM**, an event opens **500 seats** to a large crowd with two strict invariants:
1. **One seat per person** — a user can hold or own at most one seat.
2. **5-minute hold expiry** — clicking to hold a seat creates a **5-minute (300s)** session. If payment succeeds within 5 minutes, the seat is confirmed; if payment fails, the user can retry until the 5 minutes expire; if 5 minutes pass without confirmation, the seat is released back to the available pool.

---

## 1. High-Level Architecture

```text
+-------------------+        HTTP/JSON        +------------------------+
|   Browser / CLI   | ----------------------> |  HTTP Server (server)  |
|  (public/index)   | <---------------------- |  GET /seats, /health   |
+-------------------+                         |  POST /holds, /confirm |
                                              +-----------+------------+
                                                          |
                                                          v
                                              +------------------------+
                                              |   SeatHoldService      |
                                              |  - Reclaim expired     |
                                              |  - Enforce 1/person    |
                                              |  - 5-min session TTL   |
                                              +-----------+------------+
                                                          |
                                                          v
                                              +------------------------+
                                              |  In-Memory HashMaps    |
                                              |  - seats    (1..500)   |
                                              |  - userSeat (user->id) |
                                              |  - sessions (ttl map)  |
                                              +------------------------+
```

### Main Pieces
1. **HTTP API (`src/server.js`)**: Thin, stateless Node.js HTTP layer (`GET /`, `GET /health`, `GET /seats`, `POST /holds`, `POST /confirm`) with zero external dependencies.
2. **Seat Hold Service (`src/seatHoldService.js`)**: Owns the business rules—lazy expiry reclamation, 1-seat-per-person check, session creation, payment retry handling, and confirmation. Uses an injectable `clock` so 5-minute expiry can be tested deterministically.
3. **In-Memory Store (`Map` / HashMaps)**: Holds all state in O(1) lookup structures inside Node's single-threaded event loop, preventing interleaved read-modify-write races.

---

## 2. Data Model & Seat Lifecycle

Three in-memory `Map`s (HashMaps) act as the datastore:

| Store | Key | Value | Invariant / Purpose |
| --- | --- | --- | --- |
| `seats` | `seatId` (`1..500`) | `{ seatId, status, userId, sessionId, expiresAt, confirmedAt }` | Source of truth for each seat |
| `userSeat` | `userId` | `seatId` | Enforces **one seat per person** in O(1) |
| `sessions` | `sessionId` (UUID) | `{ sessionId, userId, seatId, expiresAt }` | Tracks active 5-minute payment windows |

### Seat State Machine

```text
                 holdSeat(userId)
  [available] ---------------------> [held] (5-min sessionId, expiresAt = now + 300s)
       ^                                |   \
       |                                |    \  payAndConfirm(..., paymentSuccess=false)
       |     5 min elapsed              |     +--> stays [held] (user can retry)
       +--------------------------------+
     (lazy reclaim on next operation)   |
                                        |  payAndConfirm(..., paymentSuccess=true)
                                        v
                                   [confirmed] (permanent, session deleted)
```

---

## 3. What Happens on Hold & Confirm

```text
User                     API / SeatHoldService                 In-Memory Maps
 |                                |                                   |
 |--- POST /holds {userId} ------>|                                   |
 |                                |--- 1. Reclaim expired sessions -->| (expiresAt <= now -> available)
 |                                |--- 2. Check userSeat.has(userId)->| (409 Conflict if already has seat)
 |                                |--- 3. Find 1st 'available' seat ->| (409 Sold Out if none)
 |                                |--- 4. Set 'held' + sessionId ---->| (TTL = 5 min)
 |<-- 201 {seatId, sessionId} ----|                                   |
 |                                |                                   |
 |--- POST /confirm ------------->|                                   |
 |    {userId, sessionId,         |--- 1. Reclaim expired sessions -->| (410 Gone if > 5 min)
 |     paymentSuccess}            |--- 2. If paymentSuccess=false --->| (402, hold kept for retry)
 |                                |--- 3. If paymentSuccess=true ---->| status='confirmed', delete session
 |<-- 200 {seatId, confirmedAt} --|                                   |
```

- **Idempotency**: Re-sending `POST /confirm` for an already confirmed `(userId, sessionId)` returns `200 OK` with the original confirmation instead of failing.

---

## 4. The One Decision I Was Least Sure About (and What I'd Do Instead)
**Decision:** Using an **in-memory `Map` store with lazy expiry** (reclaiming expired sessions at the start of every `holdSeat`, `payAndConfirm`, and `getSummary` call) instead of **Redis + Postgres with a background sweeper**.

- **Why I chose it here:** Zero setup, single-command execution (`npm test`), O(1) lookups, and Node's single-threaded execution guarantees zero race conditions between expiry checks and seat assignment.
- **What I'd do instead in production:** In-memory state is lost on process restart and cannot scale horizontally across multiple containers. In production, I would store active holds in **Redis** (atomic Lua script + native `EX 300` TTL so holds expire automatically without scanning) and persist confirmed bookings in **Postgres** (`SELECT ... FOR UPDATE SKIP LOCKED` + `UNIQUE(user_id)`).

---

## 5. What Changes with 10x the Crowd (Cloud & DevOps Scale)
At 10x the crowd (e.g., 50,000+ users hitting 500 seats at 10:00 AM):
1. **Edge Protection & Virtual Waiting Room:** Put rate limiting and a lightweight waiting room at the CDN / API Gateway (e.g., Cloudflare / ALB) so 99% of excess traffic is shed before reaching app compute or the database.
2. **Stateless Auto-Scaling Compute + Shared State:** Run stateless containers (Cloud Run / ECS / Kubernetes) behind a load balancer, backed by **Redis** for hot hold contention and **Postgres** for durable confirmations.
3. **Read Caching & Observability:** Serve `GET /seats` from a 1–2s cached counter instead of scanning seats, and alert on `p99` hold latency, `409/429` error spikes, hold-to-confirm conversion, and expired-hold rates.
