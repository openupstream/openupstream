-- Up Migration

-- A Bucket's key is an owner of its bucket in Garage, so the customer sets
-- CORS rules with any S3 tool (decision 165). Buckets created before, and
-- by a control plane of the version before during an update, have a key
-- without it: false until the cleanup has granted it.
alter table buckets add column key_is_owner boolean not null default false;

-- Down Migration

alter table buckets drop column key_is_owner;
