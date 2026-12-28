# Accounts and Payment Methods

The **End-of-year balance** column shows each account's calculated December closing balance, with totals for payment accounts, savings accounts, and all accounts. It includes recorded transactions and transfers according to their accounting periods and cannot be edited directly.

An opening balance marked **Linked** follows the same account's end-of-year balance in the preceding available year of the selected budget. Changes to earlier transactions, transfers, or opening balances update later linked years when refreshed. If a year is missing, the next available year follows the nearest preceding year.

To set an independent opening balance, edit it and save. A confirmation warns that this breaks the link: future changes to the previous closing balance will stop updating this opening. The account then shows an override status. **Restore link** resumes automatic updates. An override affects that account and year; its calculated closing balance still feeds later linked years.

For a budget created from a parent budget, the declared starting year keeps its parent-budget link. Explicit starting-year overrides are preserved. Deleting the parent keeps the child's latest opening balances as fixed values.

Payment methods represent how you pay (cards, bank accounts, etc). They also power account balances and projections.

## Add payment methods

- Go to Settings > Accounts.
- Add each card or account you use.
- Set an institution if you want to group by bank in the UI.

## Savings accounts

You can mark a payment method as a savings account:

- Toggle the savings flag.
- Choose a savings type (for example: epargne, prevoyance, investissements).

Savings accounts are excluded from some projections that focus on spending accounts.

## Record interest

In **Transactions**, select the account that received the credit and choose **Interest income** under Income. Enter the posting date and positive amount shown on your statement, then save. Tallix includes this category in each budget year. You can also select it when reviewing an import.

Tallix uses the receiving account to decide how to treat interest. For a linked payment method, the funding account determines the result.

- **Payment account** — Interest counts as income and increases available funds in the accounting month.
- **Savings or investment account** — Interest increases the account balance and net worth. It stays out of budget income, available funds and savings contributions.

When planning income, enter only the interest you expect to receive in payment accounts. If you move interest from savings to a payment account later, record a transfer. The money becomes available to spend when it arrives.

## Settlement day

For credit cards, set a settlement day to move charges into the correct accounting month. This helps align transactions with statements.

## Linked accounts

If a card is funded by a specific bank account, link it so balances roll up correctly in projections and assets.

## Reordering

Drag and drop payment methods to control display order.
