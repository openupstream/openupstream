-- Up Migration

-- Account tokens (decision 144) get what was designed and left for later
-- (decision 214): optional source ranges, CIDR blocks a request must come
-- from, empty for anywhere; and the owners' e-mail before a token expires.
-- `expiry_set_at` is when the current expiry was set (creation or roll):
-- an expiry set less than 14 days ahead was chosen knowingly and gets no
-- warning. `expiry_warned_for` is the expiry the warning went out for, so
-- each expiry is warned about once, and a roll starts over.
alter table account_tokens add column source_ranges cidr[] not null default '{}' check (cardinality(source_ranges) <= 20);
alter table account_tokens add column expiry_set_at timestamptz not null default now();
alter table account_tokens add column expiry_warned_for timestamptz;
update account_tokens set expiry_set_at = created_at;

-- Down Migration

alter table account_tokens drop column expiry_warned_for;
alter table account_tokens drop column expiry_set_at;
alter table account_tokens drop column source_ranges;
