/**
 * The version of the Secrets a Service's or Job's definition names
 * (decision 170), as SQL: the names and each named Secret's update time, no
 * values. It changes when the list or one of its Secrets does. The secrets
 * pass (../secrets/render.ts) records it on the row after it has written the
 * definition's Kubernetes Secret, and a Service's pods roll when the
 * recorded one changes.
 *
 * `projectId` and `names` are SQL expressions for the Project's id and the
 * `text[]` of names. Migration 1764500000000_environment.sql computes the
 * same for the rows it fills.
 */
export const envVersionSql = (projectId: string, names: string): string =>
    `md5(array_to_string(${names}, ',') || '|' || coalesce(
         (select string_agg(x.name || '@' || extract(epoch from x.updated_at)::text, ',' order by x.name)
          from secrets x where x.project_id = ${projectId} and x.name = any (${names})), ''))`;
