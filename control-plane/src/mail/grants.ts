/** Grants on Mail domains (ARCHITECTURE.md, "Mail"; decisions 242 and 260): which Services and Jobs send from them. */
import type { Db } from '../secrets/store.js';

/**
 * Lets a Service or a Job of the Mail domain's Project (`holderId`, either's
 * id) send from it; false when the Project has neither with that id, or no
 * such Mail domain. Repeating it changes nothing.
 */
export async function putMailGrant(db: Db, projectId: string, mailDomainId: string, holderId: string): Promise<boolean> {
    const granted = await db.query(
        `with holder as (
             select m.id as mail_domain_id, s.id as service_id, null::uuid as job_id
             from mail_domains m join services s on s.project_id = m.project_id where m.id = $1 and m.project_id = $2 and s.id = $3
             union all
             select m.id, null, j.id
             from mail_domains m join jobs j on j.project_id = m.project_id where m.id = $1 and m.project_id = $2 and j.id = $3
         ), inserted as (
             insert into mail_grants (mail_domain_id, service_id, job_id) select * from holder on conflict do nothing
         )
         select 1 from holder`,
        [mailDomainId, projectId, holderId],
    );
    return granted.rowCount === 1;
}

/** Takes a Service's or Job's grant away; false if it had none. */
export async function deleteMailGrant(db: Db, projectId: string, mailDomainId: string, holderId: string): Promise<boolean> {
    const deleted = await db.query(
        `delete from mail_grants mg using mail_domains m
         where m.id = mg.mail_domain_id and m.id = $1 and m.project_id = $2 and (mg.service_id = $3 or mg.job_id = $3)`,
        [mailDomainId, projectId, holderId],
    );
    return deleted.rowCount === 1;
}
