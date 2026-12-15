-- 0005: put the company in the flat spreadsheet's key.
--
-- Migration 0001 keyed staging.flat_sales on row_no alone, the spreadsheet's
-- row number. That was fine while only the demo company had a spreadsheet, but
-- the compare_designs tool runs each question against the flat table for the
-- signed-in user's company, so the seed script now copies the spreadsheet into
-- that company too. With row_no alone as the key, the copy's rows 1 to 692
-- would collide with the demo company's.
--
-- Same rule as the 3NF tables (book lesson 19.7): the company is part of every
-- key. 0001 has already run on some branches, so it is not edited; this
-- migration changes the key going forward.

ALTER TABLE staging.flat_sales DROP CONSTRAINT flat_sales_pkey;
ALTER TABLE staging.flat_sales ADD PRIMARY KEY (org_id, row_no);
