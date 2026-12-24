-- Match budget-year setup for existing budgets without changing recorded activity.
INSERT INTO budget_groups (budget_id, name, slug, type)
SELECT DISTINCT y.budget_id, 'Income', 'system-income', 'income'
FROM budget_years y
WHERE NOT EXISTS (
  SELECT 1 FROM budget_groups g WHERE g.budget_id = y.budget_id AND g.type = 'income'
);
--> statement-breakpoint
WITH income_groups AS (
  SELECT DISTINCT ON (budget_id) budget_id, id
  FROM budget_groups
  WHERE type = 'income'
  ORDER BY budget_id, sort_order, id
), added AS (
  INSERT INTO budget_items (year_id, group_id, name, slug, sort_order)
  SELECT y.id, g.id, 'Interest income', 'system-interest-income', 999
  FROM budget_years y
  JOIN income_groups g ON g.budget_id = y.budget_id
  WHERE NOT EXISTS (
    SELECT 1 FROM budget_items i WHERE i.year_id = y.id AND i.slug = 'system-interest-income'
  )
  RETURNING id
)
INSERT INTO monthly_values (item_id, month)
SELECT id, month FROM added CROSS JOIN generate_series(1, 12) AS month;
