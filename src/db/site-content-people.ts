import "server-only";

import { userDisplayNameSql } from "@/db/user-profiles";

/* Who wrote or submitted something, and a line of its words: what the release reads answer. */

export type SiteContentPerson = { userId: number; name: string | null; email: string | null };

export type SiteContentPersonColumns = {
  person_user_id: number | null;
  person_user_name: string | null;
  person_user_email: string | null;
};

/** The columns and joins that name one person, read by `readSiteContentPerson`. */
export function siteContentPersonSql(idExpression: string) {
  return {
    columns: `${idExpression} AS person_user_id,
              ${userDisplayNameSql("person_profile")} AS person_user_name,
              person_directory.email_normalized AS person_user_email`,
    joins: `LEFT JOIN phis.user_profiles person_profile ON person_profile.user_id = ${idExpression}
            LEFT JOIN phis.user_account_directory person_directory ON person_directory.id = ${idExpression}`,
  };
}

export function readSiteContentPerson(row: SiteContentPersonColumns): SiteContentPerson | null {
  return row.person_user_id == null
    ? null
    : { userId: row.person_user_id, name: row.person_user_name, email: row.person_user_email };
}

export function toSiteContentIso(value: Date | string) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** The words of the version `v`, the title first where it has one. */
export const SITE_CONTENT_PREVIEW_SQL = `(SELECT msg.msg
   FROM phis.site_content_version_text xt
   JOIN phis.tr_site_msg msg ON msg.id = xt.msg_id
   WHERE xt.version_id = v.id
   ORDER BY CASE xt.field_name WHEN 'title' THEN 0 ELSE 1 END, xt.field_name
   LIMIT 1)`;

export function clipSiteContentPreview(value: string | null, length = 160) {
  if (!value) return null;
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}
