import { NextResponse } from "next/server";

import {
  getLatestRegistrationIntentProfileByEmail,
  searchLatestRegistrationIntentProfiles,
} from "@/db/registration-intents";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";

function normalize(value: string | null) {
  return value?.trim().toLowerCase() ?? "";
}

export async function GET(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const url = new URL(request.url);
  const email = normalize(url.searchParams.get("email"));
  const query = normalize(url.searchParams.get("q"));

  if (query) {
    const matches = await searchLatestRegistrationIntentProfiles(site.id, query);

    return NextResponse.json({
      matches: matches.map((profile) => ({
        siteKey: site.key,
        email: profile.email,
        fullName: profile.fullName,
        companyName: profile.companyName,
        locale: profile.locale,
        status: profile.status,
        registeredAt: profile.createdAt,
        verifiedAt: profile.verifiedAt,
        consumedAt: profile.consumedAt,
      })),
    });
  }

  if (!email || !email.includes("@") || !email.includes(".")) {
    return NextResponse.json({ error: "Missing or invalid email." }, { status: 400 });
  }

  const profile = await getLatestRegistrationIntentProfileByEmail(site.id, email);

  return NextResponse.json({
    profile: profile
      ? {
          siteKey: site.key,
          email: profile.email,
          fullName: profile.fullName,
          companyName: profile.companyName,
          locale: profile.locale,
          status: profile.status,
          registeredAt: profile.createdAt,
          verifiedAt: profile.verifiedAt,
          consumedAt: profile.consumedAt,
        }
      : null,
  });
}
