-- Up Migration

-- A public Service has a hostname of its own (ARCHITECTURE.md, decision
-- 182): a Domain of the kind `service`, `<service>-<random>` under the
-- customer domain, always verified like the default Domain, with one Route
-- `/` to that Service. It belongs to the Service: deleting the Service
-- deletes it, and its Route with it. The public API does not list it among
-- the Project's Domains, so no Route can be added to it or removed from it.
alter table domains add column service_id uuid;
alter table domains add foreign key (service_id, project_id) references services (id, project_id) on delete cascade;
alter table domains drop constraint domains_kind_check;
alter table domains add constraint domains_kind_check check (kind in ('default', 'custom', 'service'));
alter table domains drop constraint domains_check;
alter table domains add constraint domains_check check (
    (kind = 'default' and verification_token is null and verified_at is not null and service_id is null)
    or (kind = 'custom' and verification_token is not null and service_id is null)
    or (kind = 'service' and verification_token is null and verified_at is not null and service_id is not null)
);
create unique index domains_one_per_service_key on domains (service_id) where service_id is not null;

-- Down Migration

delete from domains where kind = 'service';
drop index domains_one_per_service_key;
alter table domains drop constraint domains_check;
alter table domains add constraint domains_check check (
    (kind = 'default' and verification_token is null and verified_at is not null)
    or (kind = 'custom' and verification_token is not null)
);
alter table domains drop constraint domains_kind_check;
alter table domains add constraint domains_kind_check check (kind in ('default', 'custom'));
alter table domains drop column service_id;
