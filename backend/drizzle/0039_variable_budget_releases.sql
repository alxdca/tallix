ALTER TABLE budget_items
  ADD COLUMN released_amount numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (released_amount >= 0 AND released_amount <> 'NaN'::numeric);
