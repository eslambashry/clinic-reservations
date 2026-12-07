# pharmacy-fulfillment

**2026-12-05 — order history:** Assigned cancelled or rejected orders stay in branch history. A branch-specific decline appears as rejected to the addressed branch while unclaimed; if every route explicitly declines, the unclaimed order closes as rejected globally. Pending or accepted routes are not treated as declines. Cancelled orders do not block a new order from the prescription. Clinician listing accepts optional patientId to narrow the existing scope before paging.

**2026-10-03 — active-order creation is serialized per prescription.** Patient, doctor and authorized assistant submissions acquire the same prescription row lock through the exported prescription application service before checking for an active order. The check covers every existing order whose status is not `REJECTED` or `FULFILLED`, including an older active row behind a newer terminal row. A losing concurrent create returns `409 PHARMACY_ORDER_ALREADY_EXISTS` and creates no order items, broadcasts, audit row or outbox events. Reordering after all previous orders are terminal stays supported. This protection is independent of HTTP idempotency keys and does not change the branch-scoped prescription read/review contract. The PostgreSQL regression suite is `infrastructure/pharmacy-order-creation-concurrency.integration.spec.ts` and requires an explicitly disposable `TEST_DATABASE_URL`.

**MVP** — owns `PharmacyOrder`, `PharmacyOrderBroadcast`, `PharmacyOrderItem`, `Substitution` (see `prisma/schema/pharmacy.prisma`), per File 11 Part 03/14.

**Status:** the staff-driven lifecycle is implemented: order creation and broadcast, branch claim during quoting, a flat price with optional note, direct staff fulfillment, patient status visibility, and terminal receipt/completion. The pharmacy path no longer has a patient approve or payment step. `ACCEPTED` means priced and ready for staff fulfillment; `PAID` remains readable only for legacy rows.

Planned build order (each its own pass, per Part 39.10):
1. ~~Order creation from an `ACCEPTED` prescription + broadcast fan-out to nearby branches.~~ Done.
2. ~~Broadcast accept/decline, with the first-accept-wins concurrency test (File 11 line 456).~~ Done.
3. ~~Quote/substitution: pharmacist marks item availability, proposes substitutions, patient rejects.~~ Done, then **replaced** (see below).
4. ~~Patient approval/payment wiring.~~ Superseded on 2026-09-16: staff starts fulfillment directly after pricing; this module no longer imports `PaymentsModule` or exposes an approve endpoint.
5. Broadcast-timeout worker cron (also tightens Phase 6's currently-unscoped pharmacist review queue, Part 37.4, once the branch-scoping lookup used here is applied there too). Still not built.

**2026-08-29 — `medsuper-pharmacy-dashboard` integration pass.** The dashboard
was built against its own, never-agreed contract (`docs/PROPOSED_CONTRACT.md`
in that repo); reconciling the two surfaced that this module's item-by-item
quote (step 3 above) directly conflicted with the dashboard's "no drug data"
product decision. Resolved in the dashboard's favor — a real product-priority
call, documented as a new decision in `docs/FILE_12_Engineering_Decisions_And_Conventions.md`
(after Part 39), not a silent reversal:

- **Quote is now flat** (`totalPrice`/`note` on the
  order itself) instead of per-`PharmacyOrderItem` pricing. `SUBSTITUTION_PROPOSED`
  is now unreachable through this console (kept in the schema, forward-compat
  only). `SubmitPharmacyOrderQuoteUseCase` also now claims an unclaimed order
  as part of quoting it (the dashboard never had a separate "accept" screen) —
  `accept`/`decline`/`AcceptPharmacyOrderBroadcastUseCase`/
  `DeclinePharmacyOrderBroadcastUseCase` remain valid, separately-callable
  primitives, just unused by this particular console.
- **New: `RejectPharmacyOrderUseCase`** — `PHARMACY_STAFF` rejects a claimed
  order outright (`UNDER_REVIEW`/`ACCEPTED --> REJECTED`) or declines an
  unresponded broadcast, both behind `POST .../reject`, dispatched by actor
  role in the controller.
- **New: `FulfillPharmacyOrderUseCase`/`CompletePharmacyOrderUseCase`** —
  originally `PAID --> READY_FOR_PICKUP`/`OUT_FOR_DELIVERY --> FULFILLED`;
  since 2026-09-16, new orders progress from `ACCEPTED` directly. No `DELIVERED`
  intermediate status was added — the dashboard's own documented fallback was
  taken instead.
- **New: `ListPharmacyOrdersUseCase`** (`GET /pharmacy-orders`) — the queue
  listing item 5 above already named as missing. Role-aware: a patient's own
  orders, or a branch's claimed orders plus its incoming unanswered
  broadcasts.
- **`GetPharmacyOrderUseCase` reshaped** to match the dashboard's own
  `PharmacyOrder` type (patient/prescription projections, flat `quote`,
  `rejection`) instead of the original `items[]`/`substitutions[]` shape.
  Reuses a new `pharmacy-order-detail.mapper.ts`, shared with the list
  endpoint (which enriches every row the same way — an accepted N+1 for an
  MVP staff console, not a performance target).
- New `identity-auth` export `GetUserSummaryUseCase` and `prescriptions`
  export `GetPrescriptionSummaryUseCase` back the above.

**2026-08-29 — integration audit & hardening pass** (`docs/FILE_12_Engineering_Decisions_And_Conventions.md`
Part 41). Full workflow reconstruction + contract cross-check against the dashboard found authorization,
concurrency, and mock/live parity all sound except two real gaps, both fixed: `pharmacy_orders`/
`pharmacy_order_broadcasts` had no index beyond their primary key (added in
`20260829130000_add_pharmacy_order_queue_indexes` — the branch-queue queries and the now-hot
`findByOrderAndBranch` lookup needed one), and `fulfill`/`complete`'s test coverage was missing the
wrong-branch/no-membership/conflict cases every other use-case here already had (added, 300/300 unit tests
passing). No behavior change from Part 40's contract itself.

**2026-08-29 — real-Postgres production-readiness gate** (Part 42). Re-verified everything above against a real
disposable local Postgres instead of mocks — found and fixed one real bug `.toString()`-on-a-mock had hidden
(`GetPharmacyOrderUseCase`/`ListPharmacyOrdersUseCase`'s `quote.totalPrice` uses `.toFixed(2)`, not `.toString()` — real `Prisma.Decimal` strips trailing zeros in
`.toString()`, which no unit-test mock had ever modeled). New
`infrastructure/pharmacy-order-workflow.integration.spec.ts` proves the full workflow, 5 concurrency races, and 3
IDOR cases against real Postgres with no mocks. `identity-auth`'s `GetCurrentUserUseCase` gained `contextId` (the
caller's own branch id) so a real staff client can display which branch it's acting as — the one small addition
this pass needed to build `medsuper-pharmacy-dashboard`'s real login (previously mock-only; the dashboard could not
actually authenticate against this backend at all before this pass). Full workflow re-verified end-to-end through
the actual browser with real credentials — see Part 42 for the complete account, including a separately-discovered
tooling gap (`npm run start:dev` silently skips DTO validation; the compiled build does not — dev-only, does not
affect production).

**2026-08-29 — pharmacy audit trail read endpoint** (Part 43). Closed `docs/PROPOSED_CONTRACT.md` §6, the dashboard
gap Part 42's own browser verification confirmed was still live-mode-501-only. New `GET /pharmacy-audit`
(`PharmacyAuditController`/`ListPharmacyAuditUseCase`, `PHARMACY_STAFF` only), reading `audit_logs` through a new
`AuditService.listByResource` — no new column or migration, since every use-case here already wrote to `audit_logs`
on every transition; only a read path was missing. Raw actions map onto the dashboard's own `AuditAction` vocabulary
(`fulfill` resolves to `MARKED_READY`/`HANDED_TO_COURIER` by `fulfillment_type`; broadcast accept/decline are
dropped, not mapped); `detail` is reconstructed from `quote`/`reject`'s existing flat columns, since
each of those transitions is terminal. `search`/`action`/pagination run in memory over the branch's full history,
same MVP tradeoff as `ListPharmacyOrdersUseCase`'s enrichment N+1. 112/112 unit+integration tests passing; not
re-verified against real Postgres/browser this pass (see Part 43 for what was and wasn't checked).

**2026-09-04 — patient-triggered `confirm-receipt`.** `CompletePharmacyOrderUseCase` (Part 40 item 5) is
`PHARMACY_STAFF`-only, but no courier/tracking module exists yet (Phase 9, Delivery), so staff have no real way to
know when a home delivery actually arrives — that `complete` call on an `OUT_FOR_DELIVERY` order was always a guess.
New `POST /pharmacy-orders/{orderId}/confirm-receipt` (`ConfirmPharmacyOrderReceiptUseCase`, `PATIENT`-only,
`OUT_FOR_DELIVERY --> FULFILLED`) lets the owning patient close their own delivery order instead. Ownership checked
the same way patient-owned reads and substitution rejection do (404, not 403, for a non-owner). `READY_FOR_PICKUP` is
untouched — still staff-only via `complete`, since pickup is handed over in person. `med-super`'s pharmacy order
detail screen wires a "تأكيد الاستلام" (confirm receipt) button to this endpoint, shown only when
`status === 'OUT_FOR_DELIVERY'`.

**2026-09-16 — staff-driven pricing and fulfillment.** `POST /pharmacy-orders/{id}/approve` and its payment capture dependency were removed. `POST /pharmacy-orders/{id}/quote` accepts `totalPrice` plus optional `note`; it writes `estimated_ready_minutes = NULL` for compatibility with existing reads. Staff may call `fulfill` from `ACCEPTED` (or legacy `PAID`/`PREPARING`) and patients only observe the quote and subsequent status updates.

**2026-09-24 — clinic delivery semantics and OCR placeholder removal.** `CLINIC_HANDOVER` means the pharmacy sends the order to a clinic; like `DELIVERY`, it requires a delivery-capable pharmacy branch, transitions to `OUT_FOR_DELIVERY`, and is audited as a courier handoff. The Flutter and pharmacy staff console labels/filters reflect this distinction. At that point the delivery MVP had no courier integration or persisted clinic destination/appointment association. The 2026-09-27 addition below now records the appointment and clinic branch for new clinic handovers, while courier tracking remains absent. The no-op OCR extractor now returns no suggested items rather than persisting a fabricated drug name; pharmacists price the uploaded prescription image as before. Historical placeholder rows are hidden in the provider card.

**2026-09-27 — appointment-scoped clinic handover notifications.** New `CLINIC_HANDOVER` orders require `appointmentId` in the existing patient/provider create request. The backend verifies that appointment ownership, an active appointment status (`CONFIRMED`, `CHECKED_IN`, `IN_PROGRESS`, or `COMPLETED`), and provider affiliation scope where applicable, then stores its clinic branch as the handover destination. Other fulfillment types reject `appointmentId`. On the existing staff `fulfill` transition to `OUT_FOR_DELIVERY`, the outbox notifies the patient, the originating provider when present, and active assistants assigned to that appointment's doctor and clinic branch. If the linked appointment has since become inactive or moved branches, staff fan-out is withheld rather than guessing a recipient. The flat quote, `ACCEPTED` state, and staff-driven fulfill/complete flow are unchanged; the first quote emits one patient price notification instead of a near-simultaneous accept and quote pair. There is still no courier tracking, ETA, or evidence of physical delivery from the `OUT_FOR_DELIVERY` status alone.
When the owning patient uses the existing `confirm-receipt` action, the same transaction now notifies the originating provider, if present, that the order reached `FULFILLED`; it does not push the initiating patient a duplicate completion notice.
