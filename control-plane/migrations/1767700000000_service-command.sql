-- Up Migration

-- What a Service runs instead of its image's entrypoint and command
-- (decision 239), as a Job's: JSON arrays of strings; null: the image's.
-- The API checks their entries and sizes.
alter table services
    add column command jsonb check (jsonb_typeof(command) = 'array'),
    add column args jsonb check (jsonb_typeof(args) = 'array');

-- Down Migration

alter table services drop column args, drop column command;
