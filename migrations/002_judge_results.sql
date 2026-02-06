-- Add judge_results column for storing individual judge scores from multi-model judging
-- Each entry is a JSON array of { model, reasoning_score, methodology_score, code_quality_score, overall_score, evaluation_summary }
-- The existing top-level score columns become the averages across all judges
ALTER TABLE traces ADD COLUMN judge_results TEXT;
