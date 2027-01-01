# API Documentation

This document summarizes the REST API surface. For endpoint details, see `docs/developer/api.md`.

## Base URL

All endpoints are under `/api`.

## Auth

- `POST /api/auth/login`
- `GET /api/auth/me`
- `PATCH /api/auth/me`
- `GET /api/auth/setup` — public demo status only
- `POST /api/auth/change-password`

## User management

Only administrators can use these routes. No budget selection is required. Public signup is disabled.

- `GET /api/admin/users` returns `{ users }` with each user's ID, email, name and admin status.
- `POST /api/admin/users` accepts `{ email, password, name? }` and returns `{ user }` for a new regular user without a session token.
- `PATCH /api/admin/users/:id/password` accepts `{ newPassword }` and revokes existing sessions.
- `DELETE /api/admin/users/:id` permanently removes the user, their owned budgets, payment methods and shares.

Administrator accounts cannot be deleted or reset through these routes. Passwords for new users and resets require at least eight characters and at most 72 UTF-8 bytes.

## Budget

Budget-scoped endpoints accept an `X-Budget-Id` header. If omitted, the authenticated user's own default budget is used.

- `GET /api/budgets`
- `POST /api/budgets` (optional `parentBudgetId` to copy categories and link opening balances)
- `DELETE /api/budgets/:budgetId` (owner only; selects the budget by path ID)
- `GET /api/budgets/current/shares` (owner only)
- `POST /api/budgets/current/shares` (owner only)
- `PUT /api/budgets/current/shares/:shareId` (owner only)
- `DELETE /api/budgets/current/shares/:shareId` (owner only)

Deleting a budget permanently removes its budget-scoped data and shares while preserving
the user's payment methods. The response is `{ budgets, defaultBudgetId }`. If the last
owned budget is deleted, a new empty default budget is created in the same transaction.

- `GET /api/budget` (current year)
- `GET /api/budget/year/:year`
- `POST /api/budget/:year/releases` accepts `{"action":"release","items":[{"id":7,"amount":125.50}]}`.
  Send the full unused, unreleased amount per selected variable expense. For `"restore"`, send
  each item's stored `releasedAmount`. The batch fails with HTTP 409 for stale amounts or if
  any variable expense is overspent during release. Restores remain available.
- `GET /api/budget/summary`
- `GET /api/budget/years`
- `POST /api/budget/years`
- `PUT /api/budget/years/:id`
- `GET /api/budget/months`
- `POST /api/budget/groups`
- `PUT /api/budget/groups/reorder`
- `PUT /api/budget/groups/:id`
- `DELETE /api/budget/groups/:id`
- `POST /api/budget/items`
- `PUT /api/budget/items/move`
- `PUT /api/budget/items/reorder`
- `PUT /api/budget/items/:id`
- `DELETE /api/budget/items/:id`
- `PUT /api/budget/items/:itemId/months/:month`
- `GET /api/budget/start-year`
- `PUT /api/budget/start-year`

## Transactions

- `GET /api/transactions`
- `GET /api/transactions/year/:year`
- `GET /api/transactions/third-parties`
- `POST /api/transactions`
- `PUT /api/transactions/:id`
- `POST /api/transactions/:id/dismiss-warning`
- `DELETE /api/transactions/bulk`
- `DELETE /api/transactions/:id`

## Transfers

- `GET /api/transfers/:year`
- `GET /api/transfers/:year/accounts`
- `POST /api/transfers/:year`
- `PUT /api/transfers/:id`
- `DELETE /api/transfers/:id`

## Payment methods

- `GET /api/payment-methods`
- `POST /api/payment-methods`
- `PUT /api/payment-methods/reorder`
- `PUT /api/payment-methods/:id`
- `DELETE /api/payment-methods/:id`

## Accounts

- `GET /api/accounts/:year`
- `PUT /api/accounts/:year/balance`
- `PUT /api/accounts/payment-method/:id/savings`

## Assets

- `GET /api/assets`
- `POST /api/assets`
- `PUT /api/assets/:id/value`
- `DELETE /api/assets/:id`
- `PUT /api/assets/reorder`

## Import

- `POST /api/import/pdf`
- `POST /api/import/pdf-llm`
- `POST /api/import/bulk`
- `GET /api/import/llm-status`
- `POST /api/import/classify`

## Settings

- `GET /api/settings`
- `GET /api/settings/:key`
- `PUT /api/settings/:key`
- `DELETE /api/settings/:key`

## Health

- `GET /api/health`
