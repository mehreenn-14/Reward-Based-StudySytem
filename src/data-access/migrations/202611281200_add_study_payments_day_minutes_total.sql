-- S6 forward-only migration: add day_minutes_total to study_payments (ADR-003, BR-015)
-- Keeps existing coins_paid and points_paid column names from 202611280000_study_payments.sql
-- so merged migrations and accepted S15 tests remain untouched.

ALTER TABLE study_payments
  ADD COLUMN day_minutes_total INTEGER NOT NULL DEFAULT 0 CHECK (day_minutes_total >= 0);
