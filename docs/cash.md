# Physical USD pickup

Run `npm run migrate` with the usual migration role and runtime grants. Configure customer withdrawal SMS delivery and two distinct backoffice accounts. Backoffice writes require the session cookie and `x-marketbot-intent: cash`. Only full administrators have access across all sites. Customer calls require a bearer token. See `docs/openapi.yaml` for JSON fields.

1. Register each pickup address once with POST `/backoffice/v1/cash/sites`. Record incoming whole USD via POST `/backoffice/v1/cash/receipts` with a unique external receipt reference and image. Only approved receipts update balances. The available count excludes reserved cash.
2. POST `/v1/cash/orders` with amount, latitude and longitude in decimal degrees. Omit receiver_id for self pickup. A registered delegate must have a separate verified account, phone and national ID. Both accounts must be active, non-demo and KYC level 1 or higher.
3. GET `/backoffice/v1/cash/orders` returns sites and the latest 50 orders. Page with offset. For pending orders the plan suggests the nearest warehouse that can supply the full amount. If none can, it shows the nearest warehouse and its shortfall. No plan is available until a site exists. The admin can choose a different site.
4. If necessary, replenish the selected warehouse before approval. For incoming external cash use receipts. For a completed internal movement POST `/backoffice/v1/cash/transfers` with from_site_id, to_site_id, amount and a unique reference. Both available balances change together. This does not reserve funds for a particular order. Review identities and independently verify payment for the entire order. POST an approve decision to `/backoffice/v1/cash/orders/{id}/decision` with site_id, identity_checked and payment_checked set to true and a unique payment_reference. Approval reserves the full amount at that one site or leaves the request pending. Use reject for pending orders or cancel for approved orders before the first release. Reconcile refunds manually. There is no automatic pricing, wallet debit, reservation timeout or partial cancellation.
5. Buyer and registered delegate each GET `/v1/cash/orders` to check the approved amount, recipient and site. Each person requests their own code at POST `/v1/cash/pickups/{id}/code` and submits it to POST `/v1/cash/pickups/{id}/confirm` with their authenticator code if enabled. Never share codes with staff. SMS throttling and the newest-code slot are shared with withdrawal verification. A new code invalidates an outstanding code for the same phone.
6. A different admin compares the person with their original identity document and verified profile. POST `/backoffice/v1/cash/pickups/{id}/release` with the actual site ID, document national ID and identity_checked set to true. Both confirmations must be less than five minutes old. Self pickup requires only the buyer confirmation. Hand over the returned amount once after success. If the response is lost, check released_at and reconcile with the cashier before handing over any cash. Release completes the order.

## Guest pickup

Apply migrations 035 and 036, refresh runtime grants and reload the API and portal proxies. Start the job worker. A buyer may use `guest` instead of `receiver_id` for an unregistered person. Enter full_name, phone, national_id and the front of the card as a base64 JPEG or PNG up to 3 MiB. Only use the card with permission. Check the original document in person. The software checks the ID checksum and phone format, not a government registry.

The approving administrator opens the card, matches the details and submits card_checked along with the normal checks. At the warehouse the buyer confirms normally. A different administrator checks the guest and original card, requests POST `/backoffice/v1/cash/pickups/{id}/guest-code`, then includes the six-digit guest_code with the handover. The same operator must finish the handover within the buyer confirmation window. Guest identity rows are removed on rejection, cancellation and completion. Backups and SMS challenges have separate retention.

## Future automatic approval

All live approvals are manual. The internal `autoApproveVerified` method has no HTTP route or active caller. It requires explicit service configuration with `autoApprovalEnabled: true`, trusted identity and payment checks and a payment reference. The default exclusive threshold is 2,000 USD, configurable via `autoApproveBelow`. Insufficient single-site stock or a purchase at or above the threshold leaves the order pending. No transfers or cash releases are automated.

Migration 031 enforces one pickup per order. Reconcile any historical split pickups before upgrading an installation that used the earlier schema.

## Customers selling physical USD

Apply migrations through 034 and refresh runtime grants before deploying either panel. The flow is manual and only the verified account holder may deliver cash. Configure a quoting administrator, a keeper and a separate approver and SMS delivery. The initial USD deposit rules copy existing USDT deposit limits and fees once. Review these settings before accepting deposits. USD is an internal wallet asset and has no implicit on-chain network or guaranteed IRT valuation.

1. In the customer portal, select فروش دلار on /cash. Enter whole USD, one location and the destination wallet. POST /v1/cash/sales takes a unique UUID in Idempotency-Key. Retry the same payload with that key if the response is lost. No balance changes occur at this step.
2. In the backoffice, open USD warehouses → Cash deposits. Check the seller profile, select one receiving warehouse and enter the payout units per physical dollar. USD uses 1, IRT uses whole tomans, and USDT supports up to four decimal places. The suggestion uses distance regardless of stock. Accepting deposits does not require existing stock.
3. Review the gross amount, account deposit fee and net amount. The offer lasts 24 hours. An expired or incorrect offer must be closed and replaced. Customers can cancel before confirmation. A quote does not reserve deposit limits.
4. At the warehouse the seller accepts the exact quote and confirms their own SMS code and enrolled authenticator. The code is bound to the seller, sale, warehouse, rate, amounts, asset and expiry. The seller has up to five minutes for settlement, limited by quote expiry. Cancellation and rejection are blocked during that window.
5. The assigned keeper opens Warehouse receipts → New receipt → Customer deposit, selects the approved site and seller, checks their original ID, counts and verifies the notes and uploads the supporting receipt image. The customer retains ownership until the deposit is posted. Never submit the same cash as an external delivery.
6. A separate manager or full admin checks the image and approves the receipt. The approver cannot be the keeper or the operator who issued the quote. Customer confirmation must still be fresh. If it expires, the customer can reconfirm the same valid quote. Confirm the posted status before completing the handover. On an uncertain response, refresh the register and verify the receipt before retrying.

## Receipt register and staff roles

Deploy the API and dashboard together after applying migration 034 and refreshing runtime grants. Reload the API and web reverse proxies so the receipt endpoint accepts base64 uploads. Existing administrator accounts retain full permissions. In Admins, select one or more roles. For each warehouse role, assign at least one site independently. An administrator may review across sites but can submit receipts only with an explicit keeper assignment. Nobody can review their own receipt. Saving new access revokes the target account's existing sessions. Administrators can edit their own warehouse roles and assignments but cannot remove their own Administrator role. Sign in again after saving.

| Role | Access |
| --- | --- |
| admin | Manage personnel and sites, quote sales, transfer existing stock and approve eligible receipts across sites |
| warehouse_keeper | View assigned sites and receipts, create pending receipts for those sites |
| warehouse_admin | View and decide receipts at assigned sites |

Warehouse roles also have personal security settings. A keeper is required to submit receipts. The register assigns WH- serial numbers, supports status and warehouse filters, search by reference, serial, staff, sale or address and printing. Older postings appear as legacy records. A receipt requires one supporting JPEG or PNG up to 3 MiB. Do not upload identity documents. The API re-encodes images and checks site permissions before returning them.

Pending submissions do not change balances. Approval posts one immutable stock receipt and, for sales, the wallet ledger and sale status in the same transaction. A rejection requires a reason. Correct mistakes by submitting a new receipt after rejection. Reusing an active reference or sale is blocked. Direct sale settlement is removed. Reconciliation of completed cash movements still requires physical controls and unique source references.

### Combining roles

For example, a keeper at warehouse A can manage warehouse B. Assign both roles, check A in the keeper column and B in the manager column. Checking the same warehouse in both columns permits reviewing other keepers’ receipts there. The quoting operator still cannot approve settlement for that sale.

POST `/backoffice/v1/admins` and POST `/backoffice/v1/admins/{id}/access` accept `roles`, `keeper_site_ids` and `manager_site_ids`. Access changes replace the full selection. Legacy single-role requests can still use `role` and `site_ids`. Migration 034 preserves existing grants. Deploy the new API and dashboard together before enabling combined roles.
