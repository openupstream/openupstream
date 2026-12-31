-- Up Migration

-- Platform records (ARCHITECTURE.md, decision 259; ADR-0026): a name of a
-- DNS zone that points at the platform. Their value is the installation's
-- ingress name, so dns_records_once_key allows one per name.
alter table dns_records drop constraint dns_records_type_check;
alter table dns_records add constraint dns_records_type_check
    check (type in ('A', 'AAAA', 'CNAME', 'MX', 'TXT', 'CAA', 'SRV', 'NS', 'PLATFORM'));

-- Down Migration

delete from dns_records where type = 'PLATFORM';
alter table dns_records drop constraint dns_records_type_check;
alter table dns_records add constraint dns_records_type_check
    check (type in ('A', 'AAAA', 'CNAME', 'MX', 'TXT', 'CAA', 'SRV', 'NS'));
